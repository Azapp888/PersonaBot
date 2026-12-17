import { resolveProviderForPersona } from "../llm/factory";
import type { ChatMessage, Persona, UserHabits } from "../types";
import { logRepo } from "../db/repos/logs";
import { profileRepo } from "../db/repos/profiles";
import { settingsService } from "../settings/service";
import { timeContextLine } from "../utils/clock";
import { logger } from "../logger";
import { addDays, formatDate } from "../utils/id";
import { extractJson } from "../utils/json";
import { PROFILE_SECTIONS } from "./profile-template";

/**
 * 画像提取也遵循同一份模板：模型只能往这十个栏目里填，字段与 USER.md 一一对应，
 * 保证「结构化画像」与「记忆档案文件」永远是同一套口径。
 */
const EXTRACT_SYSTEM = `你是一个用户画像分析助手。请根据聊天记录提取用户的习惯与特征，并严格对齐下面的画像模板栏目：
${PROFILE_SECTIONS.map((s) => `- ${s.replace(/^##\s*/, "")}`).join("\n")}

只输出 JSON，不要任何解释，格式如下：
{
  "activeHours": ["活跃时段，如 20:00-23:00"],
  "expressions": ["常用表达/口头禅"],
  "interests": ["兴趣爱好"],
  "emotionTriggers": ["情绪触发点"],
  "summary": "一段 100 字以内的用户画像总结（对应模板的「用户基本资料 + 性格与沟通风格」）"
}`;

function heuristicHabits(personaId: string, userId: string, since: number): UserHabits {
  const rows = logRepo.messagesSince(personaId, userId, since).filter((r: any) => r.direction === "in");
  const hourBuckets = new Map<number, number>();
  for (const row of rows) {
    const h = new Date(row.created_at).getHours();
    const bucket = Math.floor(h / 2) * 2;
    hourBuckets.set(bucket, (hourBuckets.get(bucket) ?? 0) + 1);
  }
  const activeHours = [...hourBuckets.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([h]) => `${String(h).padStart(2, "0")}:00-${String(h + 2).padStart(2, "0")}:00`);
  return {
    activeHours,
    expressions: [],
    interests: [],
    emotionTriggers: [],
    summary: rows.length ? `近期互动 ${rows.length} 条，活跃于 ${activeHours.join("、") || "未知时段"}。` : "",
  };
}

/**
 * 把「模型输出的 JSON」或「库里已有的脏数据」规整成合法 UserHabits。
 *
 * 这些字段最终会被 `.join()` / `.map()` 使用，一旦不是字符串数组就会在
 * syncMemoryFiles → generateFileContents 里抛 TypeError，且该函数在 try 之外，
 * 结果是**该用户此后每条消息都崩**、UI 也无法恢复（要改库）。因此每层都兜底。
 */
export function normalizeHabits(raw: unknown, fallback: UserHabits): UserHabits {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Partial<UserHabits>;
  const strArray = (v: unknown, fb: string[]): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : fb;
  return {
    activeHours: strArray(obj.activeHours, fallback.activeHours),
    expressions: strArray(obj.expressions, fallback.expressions),
    interests: strArray(obj.interests, fallback.interests),
    emotionTriggers: strArray(obj.emotionTriggers, fallback.emotionTriggers),
    summary: typeof obj.summary === "string" ? obj.summary : fallback.summary,
  };
}

export async function extractUserHabits(persona: Persona, userId: string): Promise<UserHabits> {
  const since = addDays(new Date(), -14).getTime();
  const rows = logRepo.messagesSince(persona.id, userId, since);
  if (!rows.length) {
    // 读路径也兜底：历史脏数据可能已经落库，不能让它继续把消息处理带崩。
    return normalizeHabits(profileRepo.ensure(persona.id, userId).habits, heuristicHabits(persona.id, userId, since));
  }
  const transcript = rows
    .map((r: any) => `${r.direction === "in" ? "用户" : "角色"}: ${r.content}`)
    .join("\n")
    .slice(0, 6000);

  const heuristic = heuristicHabits(persona.id, userId, since);
  try {
    const { provider } = resolveProviderForPersona(persona);
    const tz = settingsService.get().timezone;
    const messages: ChatMessage[] = [
      { role: "system", content: EXTRACT_SYSTEM },
      { role: "user", content: `${timeContextLine(tz)}\n（请据此理解聊天记录中的相对时间与用户作息）\n\n${transcript}` },
    ];
    const result = await provider.chat(messages, { temperature: 0.2, maxTokens: 800 });
    // A-06：用共享的 extractJson 而不是裸 JSON.parse。
    // 模型几乎总会在 JSON 前后加解释文字/代码围栏，裸 parse 必然抛错 →
    // 画像永远只有 heuristic 兜底，且每轮都白花一次模型调用 + 刷一条 warn。
    const parsed = (extractJson(result.content) ?? {}) as Partial<UserHabits>;
    // 模型输出不可信：字段类型必须逐个校验，缺省/畸形一律回退 heuristic。
    const habits = normalizeHabits(parsed, heuristic);
    profileRepo.updateHabits(persona.id, userId, habits);
    return habits;
  } catch (err) {
    logger.warn({ personaId: persona.id, userId, err: (err as Error).message }, "habit extraction fell back to heuristic");
    profileRepo.updateHabits(persona.id, userId, heuristic);
    return heuristic;
  }
}

export function lastInteractionLabel(personaId: string, userId: string): string {
  const profile = profileRepo.find(personaId, userId);
  return profile?.lastInteractionAt ? formatDate(profile.lastInteractionAt) : "—";
}
