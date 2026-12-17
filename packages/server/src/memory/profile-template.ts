import { memoryRepo } from "../db/repos/memories";
import { profileRepo } from "../db/repos/profiles";
import { memoryFileRepo } from "../db/repos/memoryFiles";
import { resolveProviderForPersona } from "../llm/factory";
import { settingsService } from "../settings/service";
import { timeContextLine } from "../utils/clock";
import { logger } from "../logger";
import { truncate } from "../utils/json";
import { formatDate } from "../utils/id";
import type { ChatMessage, Persona } from "../types";
import {
  APPEND_MARKER,
  MEMORY_FILE_NAMES,
  readMemoryFile,
  splitAppendRegion,
  writeMemoryFile,
  syncMemoryFiles,
} from "./service";

/**
 * 记忆 + 用户画像模板（单一事实来源）。
 *
 * 设计目标：
 * - **所有 AI 生成都按这个模板来**：画像、记忆档案、模板整理、追加区都写同一套栏目；
 * - **实时更新**：每轮对话后异步刷新；
 * - **用户可以改，但主要仍由 AI 编写**：用户保存时只锁定「他自己改过的行」，
 *   其余行继续由 AI 重写；AI 新内容写进追加区，不改用户原文。
 */
export const PROFILE_TEMPLATE = `# 记忆与用户画像

## 一、用户基本资料
- 称呼：
- 身份 / 职业：
- 所在城市：
- 年龄段：
- 其他关键信息：

## 二、关系定位
- 关系类型：
- 称呼方式：
- 相处模式：
- 边界与禁忌：

## 三、性格与沟通风格
- 性格特征：
- 说话风格：
- 常用表达 / 口头禅：
- 情绪触发点：
- 雷区（不要说的话 / 做的事）：

## 四、偏好与习惯
- 喜欢：
- 讨厌：
- 兴趣爱好：
- 作息与活跃时段：
- 饮食习惯 / 生活琐事：

## 五、重要约定与承诺
-

## 六、重要事件时间线
- YYYY-MM-DD：

## 七、当前状态（实时更新）
- 情绪：
- 正在忙的事：
- 身体 / 作息状态：
- 最近在担心的事：

## 八、待办与未完成事项
-

## 九、最近聊过的话题
-

## 十、沟通注意事项
-`;

/** 模板栏目标题（顺序即校验顺序）。 */
export const PROFILE_SECTIONS = [
  "## 一、用户基本资料",
  "## 二、关系定位",
  "## 三、性格与沟通风格",
  "## 四、偏好与习惯",
  "## 五、重要约定与承诺",
  "## 六、重要事件时间线",
  "## 七、当前状态（实时更新）",
  "## 八、待办与未完成事项",
  "## 九、最近聊过的话题",
  "## 十、沟通注意事项",
] as const;

/** 模板管理的记忆文件（USER.md 承载用户画像）。 */
export const PROFILE_FILE = "USER.md" as const;

/** 返回内容里缺失的栏目（空数组 = 结构合法）。 */
export function missingProfileSections(content: string): string[] {
  return PROFILE_SECTIONS.filter((heading) => !content.includes(heading));
}

interface SectionMap {
  order: string[];
  body: Map<string, string[]>;
}

/** 把 Markdown 按 `## ` 二级标题切成栏目（保留标题顺序与未知栏目）。 */
export function parseSections(content: string): SectionMap {
  const order: string[] = [];
  const body = new Map<string, string[]>();
  let current: string | null = null;
  for (const raw of content.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (/^##\s+/.test(line)) {
      current = line.trim();
      if (!body.has(current)) {
        body.set(current, []);
        order.push(current);
      }
      continue;
    }
    if (current === null) continue;
    body.get(current)!.push(line);
  }
  return { order, body };
}

/**
 * 用户编辑保护：从用户保存的版本里挑出「用户实际改过的行」。
 *
 * 做法是逐栏目做行级差：用户版本里有、而 AI 上一版没有的行，视为用户新增/改写；
 * 这些行在 AI 下次重写时会被原样保留并置顶。这样用户的小修正不会被 AI 覆盖，
 * 而大部分栏目仍是 AI 写的。
 */
export function userPinnedLines(aiBaseline: string, userEdited: string): Map<string, string[]> {
  const pins = new Map<string, string[]>();
  const base = parseSections(aiBaseline);
  const user = parseSections(userEdited);
  for (const [section, userLines] of user.body) {
    const baseSet = new Set((base.body.get(section) ?? []).map((l) => l.trim()));
    const kept = userLines
      .map((l) => l.trimEnd())
      .filter((l) => l.trim())
      .filter((l) => !baseSet.has(l.trim()));
    if (kept.length) pins.set(section, kept);
  }
  return pins;
}

/**
 * 把 AI 生成内容按模板合并：
 * 1. 固定栏目顺序（模板顺序），未知栏目排在最后；
 * 2. 用户锁定行置顶保留；
 * 3. AI 内容去重后跟上；
 * 4. 空栏目写「（暂无）」。
 */
export function mergeIntoTemplate(
  aiContent: string,
  pins: Map<string, string[]> = new Map(),
  existing = "",
): string {
  const ai = parseSections(aiContent);
  const old = parseSections(existing);
  const lines: string[] = ["# 记忆与用户画像", ""];
  const extra = [...ai.order, ...old.order].filter(
    (s) => !(PROFILE_SECTIONS as readonly string[]).includes(s) && s !== "# 记忆与用户画像",
  );

  for (const section of [...PROFILE_SECTIONS, ...Array.from(new Set(extra))]) {
    lines.push(section);
    const seen = new Set<string>();
    const out: string[] = [];
    const pushLine = (line: string) => {
      const key = line.trim();
      if (!key || key === "-" || seen.has(key)) return;
      seen.add(key);
      out.push(line.trimEnd());
    };
    for (const line of pins.get(section) ?? []) pushLine(line);
    for (const line of old.body.get(section) ?? []) {
      if ((pins.get(section) ?? []).some((p) => p.trim() === line.trim())) pushLine(line);
    }
    for (const line of ai.body.get(section) ?? []) pushLine(line);
    if (!out.length) out.push("- （暂无）");
    lines.push(...out, "");
  }
  return lines.join("\n").trimEnd() + "\n";
}

const PROFILE_SYSTEM = `你是「记忆与用户画像」的编写助手。请把已有素材整理进给定模板。

硬性要求：
1. 严格使用模板的十个栏目，栏目名称与顺序不得改变，不得新增或删除栏目；
2. 只写有依据的信息：可以合并同类项、去重、按时间排序，绝不能编造不存在的事实；
3. 「用户锁定」栏目/行是用户亲手写的，必须原样保留，不得改写、删除或与之矛盾；
4. 每条信息一行，尽量简短，保留人名、地点、日期、约定、称呼、忌讳等细节；
5. 时间线按时间排序，日期未知的放最后并标注「日期未知」；
6. 「当前状态（实时更新）」只保留最近的信息，过期的旧状态直接丢弃；
7. 输出纯 Markdown 正文，不要代码块围栏，不要解释性文字。`;

export interface ProfileRefreshResult {
  ok: boolean;
  content: string;
  wrote: boolean;
  reason?: string;
}

/**
 * 实时刷新的节流窗口：同一用户 10 分钟内最多刷新一次，避免每条消息都多打一次模型。
 * 手动「预览 / 写入」按钮传 force=true 不受限制。
 */
const REFRESH_THROTTLE_MS = 10 * 60 * 1000;
const lastRefreshAt = new Map<string, number>();

function throttled(key: string, force: boolean): boolean {
  const last = lastRefreshAt.get(key);
  return !force && last !== undefined && Date.now() - last < REFRESH_THROTTLE_MS;
}

/**
 * 用 AI 按模板刷新用户画像（USER.md）。
 *
 * - 素材：三个记忆文件 + 原子事实 + 用户画像（habits）+ 用户身份；
 * - 用户已手动编辑时：只锁定他改过的行，其余栏目仍由 AI 重写；
 * - 写盘时保留用户原文（AI 内容进追加区），并标记文件仍可被 AI 追加；
 * - 每用户 10 分钟节流一次（force 可跳过），供每轮对话后异步调用。
 */
export async function refreshProfileTemplate(
  persona: Persona,
  userId: string,
  opts: { preview?: boolean; maxFacts?: number; force?: boolean } = {},
): Promise<ProfileRefreshResult> {
  const throttleKey = `${persona.id}:${userId}`;
  if (!opts.preview && throttled(throttleKey, opts.force === true)) {
    return { ok: true, content: "", wrote: false, reason: "10 分钟内刚刷新过" };
  }
  lastRefreshAt.set(throttleKey, Date.now());
  const settings = settingsService.get();
  const existing = readMemoryFile(persona.id, userId, PROFILE_FILE) ?? "";
  const { base } = splitAppendRegion(existing);
  const record = memoryFileRepo.find(persona.id, userId, PROFILE_FILE);
  const pins =
    record?.userEdited && record.baseContent
      ? userPinnedLines(record.baseContent, base)
      : new Map<string, string[]>();

  const parts: string[] = [];
  for (const name of MEMORY_FILE_NAMES) {
    const content = readMemoryFile(persona.id, userId, name);
    if (content?.trim()) parts.push(`### 文件：${name}\n${truncate(content, 4000)}`);
  }
  const facts = memoryRepo.listByUser(persona.id, userId).slice(0, opts.maxFacts ?? 150);
  if (facts.length) {
    parts.push(
      `### 原子事实\n${facts
        .map((m) => `- [${m.sourceDate}][重要性 ${m.importance}${m.pinned ? " 永久" : ""}] ${m.content}`)
        .join("\n")}`,
    );
  }
  const profile = profileRepo.find(persona.id, userId);
  if (profile) {
    parts.push(
      `### 画像字段\n${JSON.stringify(profile.habits, null, 2)}\n` +
        `最后互动：${profile.lastInteractionAt ? formatDate(profile.lastInteractionAt) : "未知"}`,
    );
  }
  if (!parts.length) {
    return { ok: false, content: PROFILE_TEMPLATE, wrote: false, reason: "没有可用于生成画像的素材（先聊几句或导入记忆）" };
  }

  const pinBlock = pins.size
    ? [...pins.entries()].map(([section, lines]) => `${section}\n${lines.join("\n")}`).join("\n\n")
    : "（无）";

  const messages: ChatMessage[] = [
    { role: "system", content: PROFILE_SYSTEM },
    {
      role: "user",
      content: [
        timeContextLine(settings.timezone),
        `角色：${persona.name}；用户：${userId}`,
        "模板骨架：",
        "```markdown",
        PROFILE_TEMPLATE,
        "```",
        "用户锁定内容（必须原样保留）：",
        pinBlock,
        "现有材料：",
        parts.join("\n\n"),
      ].join("\n\n"),
    },
  ];

  try {
    const { provider } = resolveProviderForPersona(persona);
    const result = await provider.chat(messages, { temperature: 0.2, maxTokens: 2000 });
    const raw = result.content.trim();
    if (!raw) return { ok: false, content: existing || PROFILE_TEMPLATE, wrote: false, reason: "模型没有返回内容" };
    const merged = mergeIntoTemplate(raw, pins, base);
    if (opts.preview) return { ok: true, content: merged, wrote: false };

    const missing = missingProfileSections(merged);
    if (missing.length) {
      logger.warn({ personaId: persona.id, userId, missing }, "profile template rejected: missing sections");
      return { ok: false, content: merged, wrote: false, reason: `缺少栏目：${missing.join("、")}` };
    }
    // 用户原文保留在标记之前，AI 内容写进追加区；之后仍允许继续追加。
    const next = `${base.trimEnd()}\n\n${APPEND_MARKER}\n${merged}\n`;
    writeMemoryFile(persona, userId, PROFILE_FILE, next);
    memoryFileRepo.setAppendEnabled(persona.id, userId, PROFILE_FILE, true);
    syncMemoryFiles(persona, userId);
    logger.info({ personaId: persona.id, userId, pinned: pins.size }, "profile template refreshed");
    return { ok: true, content: next, wrote: true };
  } catch (err) {
    logger.warn({ personaId: persona.id, userId, err: (err as Error).message }, "profile template refresh failed");
    return { ok: false, content: existing || PROFILE_TEMPLATE, wrote: false, reason: (err as Error).message };
  }
}
