import { resolveProviderForPersona } from "../llm/factory";
import { memoryRepo } from "../db/repos/memories";
import { MEMORY_FILE_NAMES, memoryDirPath, readMemoryFile, writeMemoryFile } from "./service";
import { PROFILE_SECTIONS, PROFILE_TEMPLATE, missingProfileSections } from "./profile-template";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { settingsService } from "../settings/service";
import { timeContextLine } from "../utils/clock";
import { logger } from "../logger";
import { truncate } from "../utils/json";
import type { ChatMessage, Persona } from "../types";

/**
 * 固定记忆模板。
 *
 * 与「记忆与用户画像模板」共用同一份骨架（memory/profile-template.ts），
 * 保证所有 AI 生成（画像、档案、模板整理）口径一致。
 * 用户在记忆页点击「按模板整理」时，AI 只负责把已有记忆归位到这些栏目，不新增栏目。
 */
export const MEMORY_TEMPLATE = PROFILE_TEMPLATE;

const TEMPLATE_SYSTEM = `你是一个记忆档案整理助手。请把下面的现有记忆整理成一份结构化「记忆档案」。

硬性要求：
1. 严格使用给定模板的十个栏目，栏目名称与顺序不得改变，不得新增或删除栏目；
2. 只整理已有信息：可以合并同类项、去重、按时间排序，但绝不能编造不存在的事实；
3. 每条信息尽量简短（一行一条），保留人名、地点、日期、约定、称呼、忌讳等关键细节；
4. 模板中的空栏目保留标题，内容写「（暂无）」；
5. 时间线按时间先后排列，日期未知的写在最后并标注「日期未知」；
6. 「当前状态（实时更新）」只写最近的状态，过期信息丢弃；
7. 输出纯 Markdown 正文，不要代码块围栏，不要任何解释性文字。`;

export interface TemplateApplyResult {
  /** 写入（或预览）的目标记忆文件名。 */
  name: string;
  content: string;
  preview: boolean;
  /** 参与整理的来源文件。 */
  sources: string[];
}

/**
 * 用 AI 把当前记忆文件与原子事实按固定模板重新整理。
 *
 * - preview=true：只返回整理结果，不写盘，供前端预览确认；
 * - preview=false：写入 MEMORY.md，并标记为「手动编辑」，避免被自动总结覆盖。
 */
export async function reorganizeMemoryWithTemplate(
  persona: Persona,
  userId: string,
  opts: { preview?: boolean } = {},
): Promise<TemplateApplyResult> {
  const target = MEMORY_FILE_NAMES[0];
  const sources: string[] = [];
  const parts: string[] = [];

  for (const name of MEMORY_FILE_NAMES) {
    const content = readMemoryFile(persona.id, userId, name);
    if (content && content.trim()) {
      sources.push(name);
      parts.push(`### 文件：${name}\n${truncate(content, 6000)}`);
    }
  }

  const facts = memoryRepo.listByUser(persona.id, userId);
  if (facts.length) {
    sources.push(`结构化记忆 ${facts.length} 条`);
    const lines = facts
      .slice(0, 200)
      .map((m) => `- [${m.sourceDate}][重要性 ${m.importance}${m.pinned ? " 永久" : ""}] ${m.content}`);
    parts.push(`### 结构化记忆（原子事实 / 分层记忆）\n${lines.join("\n")}`);
  }

  if (!parts.length) {
    // A-04：空素材时也要尊重调用方的 preview 意图。
    // 旧实现无论 preview 传什么都返回 preview:true，前端点「写入」拿到的仍是预览，
    // 于是陷入「点写入 → 还是预览」的循环。
    if (opts.preview) {
      return {
        name: target,
        content: MEMORY_TEMPLATE,
        preview: true,
        sources,
      };
    }
    throw new Error("没有可用于整理模板的记忆素材（请先生成记忆，或选择「预览」）");
  }

  const settings = settingsService.get();
  const messages: ChatMessage[] = [
    { role: "system", content: TEMPLATE_SYSTEM },
    {
      role: "user",
      content: [
        timeContextLine(settings.timezone),
        "以下模板是要生成的记忆档案骨架：",
        "```markdown",
        MEMORY_TEMPLATE,
        "```",
        `角色：${persona.name}；用户：${userId}`,
        "现有记忆材料：",
        parts.join("\n\n"),
      ].join("\n\n"),
    },
  ];

  const { provider } = resolveProviderForPersona(persona);
  const result = await provider.chat(messages, { temperature: 0.2, maxTokens: 2000 });
  const content = result.content.trim();
  if (!content) {
    throw new Error("模型没有返回整理结果");
  }

  if (opts.preview) {
    return { name: target, content, preview: true, sources };
  }

  // A-13：写入前必须校验模型确实按模板栏目输出。
  // 旧实现只判空，于是模型回显一句 151 字的文本就能把整份 1790 字的 MEMORY.md 覆盖掉，
  // 并把 userEdited 置 true 导致自动生成永久停止——全程 200、无任何告警。
  const missing = missingTemplateSections(content);
  if (missing.length) {
    logger.warn(
      { personaId: persona.id, userId, missing, length: content.length },
      "template reorganize output rejected: missing required sections",
    );
    throw new Error(`模型输出缺少必要栏目（${missing.join("、")}），已拒绝写入以免覆盖现有档案`);
  }

  // 写盘前留一份旧内容，便于覆盖后回滚（同目录 MEMORY.md.bak）
  backupMemoryFile(persona.id, userId, target);

  writeMemoryFile(persona, userId, target, content);
  logger.info({ personaId: persona.id, userId, sources: sources.length }, "memory files reorganized with template");
  return { name: target, content, preview: false, sources };
}

/** 模板要求的栏目标题（与记忆 / 画像模板同源）。 */
export const TEMPLATE_SECTIONS = PROFILE_SECTIONS as readonly string[];

/** 返回模型输出里缺失的栏目标题（空数组 = 结构合法）。 */
export function missingTemplateSections(content: string): string[] {
  const missing = missingProfileSections(content);
  if (!missing.length) return missing;
  // 兼容旧档案：只有当输出是一份**完整**的旧版 7 栏目档案时才接受，
  // 残缺的旧格式仍按新模板报告缺失（否则半份档案也能通过校验并覆盖现有文件）。
  const legacyComplete = LEGACY_SECTIONS.every((heading) => content.includes(heading));
  return legacyComplete ? [] : missing;
}

/** 旧版「记忆档案」的 7 个栏目（仅用于兼容历史文件）。 */
const LEGACY_SECTIONS = [
  "## 一、基本资料",
  "## 二、关系定位",
  "## 三、重要约定与承诺",
  "## 四、偏好与习惯",
  "## 五、重要事件时间线",
  "## 六、待办与未完成事项",
  "## 七、沟通注意事项",
];

/**
 * 覆盖前把旧内容备份到同目录 `<name>.bak`（A-13）。
 *
 * 抽成独立函数只为可测：模板写入分支需要一个能返回合规 7 栏目的模型，
 * 而单测里只有 MockProvider（内容不可控）。这样至少能直接断言
 * 「旧内容被原样留了一份」这个行为本身。
 * 返回是否真的写了备份（无旧内容时不写）。
 */
export function backupMemoryFile(personaId: string, userId: string, name: string): boolean {
  const before = readMemoryFile(personaId, userId, name);
  if (!before || !before.trim()) return false;
  try {
    writeFileSync(join(memoryDirPath(personaId, userId), `${name}.bak`), before, "utf8");
    return true;
  } catch (err) {
    logger.warn({ personaId, err: (err as Error).message }, "memory backup write failed, continue");
    return false;
  }
}
