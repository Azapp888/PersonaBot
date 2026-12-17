import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { config } from "../config";
import { memoryRepo } from "../db/repos/memories";
import { profileRepo } from "../db/repos/profiles";
import { memoryFileRepo } from "../db/repos/memoryFiles";
import { userIdentityRepo } from "../db/repos/user-identities";
import { settingsService } from "../settings/service";
import type { Memory, MemoryKind, Persona } from "../types";
import { addDays, formatDate } from "../utils/id";
import type { MemoryFiles } from "../persona/prompt";
import { logger } from "../logger";
import { retrieveRelevantMemories } from "./relevant";
import { truncate } from "../utils/json";
import { createHash } from "node:crypto";

/** 三个可由用户在网页端直接编辑的记忆文件。 */
export const MEMORY_FILE_NAMES = ["MEMORY.md", "USER.md", "persona-state.md"] as const;

/**
 * AI 追加区标记：用户原文与其后的 AI 累积内容以此为界。
 * 追加时只在该标记之后写入，用户原文（标记之前）永不被修改。
 */
export const APPEND_MARKER = "<!-- AI:APPEND -->";

/** 记忆文件名只能是这三个：写入与追加都按白名单收口。 */
export function isMemoryFileName(name: string): name is (typeof MEMORY_FILE_NAMES)[number] {
  return (MEMORY_FILE_NAMES as readonly string[]).includes(name);
}

/** 路径段里不允许出现的字符：分隔符、控制字符，以及任何 `..` 上跳序列。 */
const UNSAFE_SEGMENT = /[\\/\u0000-\u001f]|\.\./;

/**
 * 校验一个「作为目录名使用」的标识（角色 ID / 用户 ID）。
 *
 * 之前 `memoryDir()` 直接把 personaId / userId 拼进 `resolve()`，
 * 传 `../../../../..` 就能把记忆文件读写到任意目录（已实测读到 `C:\Windows\win.ini`）。
 * 这里只做**拒绝**、不改写：合法的 QQ openid / external id 原样通过，历史目录名不受影响。
 */
export function assertSafePathSegment(value: string, label = "路径段"): string {
  const raw = String(value ?? "").trim();
  if (!raw) throw new Error(`非法${label}：不能为空`);
  if (raw === "." || raw === "..") throw new Error(`非法${label}：不允许相对路径`);
  if (UNSAFE_SEGMENT.test(raw)) throw new Error(`非法${label}：包含路径分隔符或上跳序列`);
  return raw;
}

/** 记忆根目录（不含任何用户输入）。 */
export function memoryRoot(): string {
  return resolve(config.dataDir, "memory");
}

/** 计算记忆目录路径并做前缀断言，**不创建目录**（读操作不应产生副作用）。 */
export function memoryDirPath(personaId: string, userId: string): string {
  const base = memoryRoot();
  const dir = resolve(base, assertSafePathSegment(personaId, "角色 ID"), assertSafePathSegment(userId, "用户 ID"));
  // 即便上面的字符校验被绕过，落地路径也必须仍在 memory 根目录之下
  if (dir !== base && !dir.startsWith(base + sep)) throw new Error("非法记忆路径：超出记忆根目录");
  return dir;
}

function memoryDir(personaId: string, userId: string): string {
  const dir = memoryDirPath(personaId, userId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

interface FileBundle {
  "MEMORY.md": string;
  "USER.md": string;
  "persona-state.md": string;
}

/** 依据数据库中的结构化记忆 / 画像，生成三个记忆文件的默认内容。 */
function generateFileContents(persona: Persona, userId: string): FileBundle {
  const memories = memoryRepo.listByUser(persona.id, userId);
  const profile = profileRepo.find(persona.id, userId);
  const identity = userIdentityRepo.find(persona.id, userId);
  const settings = settingsService.get();
  const byType = (t: string) => memories.filter((m) => m.type === t);
  const core = memoryRepo.listCore(persona.id, userId, settings.memoryCoreImportance, settings.memoryCoreMaxFacts);

  const memoryMd = [
    `# MEMORY.md · ${persona.name} ← ${userId}`,
    "",
    "## 核心记忆（永久保留，受保护，未经允许不得遗忘）",
    ...(core.length
      ? core.map((m) => `- [${kindLabel(m.kind)}] ${m.content}`)
      : ["（暂无）"]),
    "",
    "## 长期记忆（月）",
    ...(byType("monthly").length ? byType("monthly").map((m) => `- (${m.sourceDate}) ${m.content}`) : ["（暂无）"]),
    "",
    "## 中期记忆（两周精简 / 三日）",
    ...(byType("biweekly").length || byType("three_day").length
      ? [
          ...byType("biweekly").map((m) => `- (${m.sourceDate}) ${m.content}`),
          ...byType("three_day").map((m) => `- (${m.sourceDate}) ${m.content}`),
        ]
      : ["（暂无）"]),
    "",
    "## 近期记忆（日）",
    ...(byType("daily").length ? byType("daily").map((m) => `### ${m.sourceDate}\n${m.content}`) : ["（暂无）"]),
    "",
    "## 导入的历史记忆",
    ...(byType("imported").length ? byType("imported").map((m) => `### ${m.sourceDate}\n${m.content}`) : ["（暂无）"]),
    "",
  ].join("\n");

  const userMd = [
    `# USER.md · 用户画像（按模板生成）`,
    "",
    `- 用户 ID: ${userId}`,
    `- 最后互动: ${profile?.lastInteractionAt ? formatDate(profile.lastInteractionAt) : "—"}`,
    `- 最后主动消息: ${profile?.lastProactiveAt ? formatDate(profile.lastProactiveAt) : "—"}`,
    "",
    "## 一、用户基本资料",
    `- 称呼: ${identity?.nickname || "（未知）"}`,
    identity?.realName ? `- 真名: ${identity.realName}` : "",
    `- 关系: ${identity?.relationship || "（未设定）"}`,
    "",
    "## 二、关系定位",
    `- 称呼方式: ${identity?.addressPreference || "（未设定）"}`,
    `- 边界与禁忌: ${identity?.boundaries || "（未设定）"}`,
    "",
    "## 三、性格与沟通风格",
    `- 常用表达: ${(profile?.habits?.expressions ?? []).join("、") || "—"}`,
    `- 情绪触发点: ${(profile?.habits?.emotionTriggers ?? []).join("、") || "—"}`,
    "",
    "## 四、偏好与习惯",
    `- 兴趣爱好: ${(profile?.habits?.interests ?? []).join("、") || "—"}`,
    `- 活跃时段: ${(profile?.habits?.activeHours ?? []).join("、") || "—"}`,
    "",
    "## 七、当前状态（实时更新）",
    profile?.habits?.summary ?? "（暂无）",
    "",
  ]
    .filter((line) => line !== "")
    .join("\n");

  const stateMd = [
    `# persona-state.md · ${persona.name}`,
    "",
    `- 角色: ${persona.name}`,
    `- 简介: ${persona.description || "—"}`,
    `- 性格: ${(persona.personality.traits ?? []).join("、") || "—"}`,
    `- 情绪倾向: ${persona.personality.emotionalTendency || "—"}`,
    `- 已启用技能: ${(persona.skills ?? []).join("、") || "—"}`,
    `- 更新时间: ${new Date().toISOString()}`,
    "",
  ].join("\n");

  return { "MEMORY.md": memoryMd, "USER.md": userMd, "persona-state.md": stateMd };
}

/**
 * 将结构化记忆与人设状态落盘为 Markdown 文件（文件化记忆架构）。
 * 已被用户手动编辑过的文件不会被自动生成内容覆盖。
 */
export function syncMemoryFiles(persona: Persona, userId: string): void {
  const dir = memoryDir(persona.id, userId);
  const generated = generateFileContents(persona, userId);

  try {
    for (const name of MEMORY_FILE_NAMES) {
      const override = memoryFileRepo.find(persona.id, userId, name);
      const content = override?.userEdited ? override.content : generated[name];
      writeFileSync(resolve(dir, name), content, "utf8");
    }
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "sync memory files failed");
  }
}

/** 读取三个记忆文件内容（供注入 System Prompt）。会先按最新数据同步未被手动编辑的文件。 */
export function loadMemoryFiles(persona: Persona, userId: string): MemoryFiles {
  syncMemoryFiles(persona, userId);
  return {
    memory: readMemoryFile(persona.id, userId, "MEMORY.md") ?? undefined,
    user: readMemoryFile(persona.id, userId, "USER.md") ?? undefined,
    personaState: readMemoryFile(persona.id, userId, "persona-state.md") ?? undefined,
  };
}

/** 记忆文件注入的上一轮快照：文件 → 内容摘要，用于增量注入判断。 */
export type MemoryFileDigests = Record<string, string>;

/** 计算内容摘要（带长度前缀，避免极短内容碰撞造成误判）。 */
export function digestMemory(content: string): string {
  return createHash("sha1").update(`${content.length}:${content}`).digest("hex");
}

/**
 * 按字节上限截断记忆文件内容。
 * AI 追加区位于文件尾部，越新的内容越靠后，因此「保尾弃头」：优先保留最近的信息，
 * 并在头部标注被截断，避免模型误以为文件开头就是这样。
 */
export function clampMemoryFile(content: string, maxBytes: number): { content: string; truncated: boolean } {
  if (maxBytes <= 0) return { content, truncated: false };
  const size = Buffer.byteLength(content, "utf8");
  if (size <= maxBytes) return { content, truncated: false };
  const buf = Buffer.from(content, "utf8");
  // 从尾部截取 maxBytes，可能切断多字节字符，用 toString 时替换为 U+FFFD 后再去掉
  let tail = buf.subarray(buf.length - maxBytes).toString("utf8").replace(/^\uFFFD+/, "");
  tail = `（文件过大，已省略较早内容，以下为最近部分）\n${tail}`;
  return { content: tail, truncated: true };
}

/**
 * 增量注入：对每个记忆文件，若内容与上一轮摘要一致，则只返回占位提示；
 * 否则返回（截断后的）完整内容，并更新摘要。
 * 返回处理后的文件内容，digests 会被就地更新，调用方需负责持久化。
 */
export function incrementalMemoryFiles(
  files: MemoryFiles,
  digests: MemoryFileDigests,
  maxBytes: number,
  enabled: boolean,
): MemoryFiles {
  const entries: [keyof MemoryFiles, string | undefined][] = [
    ["memory", files.memory],
    ["user", files.user],
    ["personaState", files.personaState],
  ];
  const out: MemoryFiles = {};
  for (const [key, raw] of entries) {
    if (raw === undefined || !raw.trim()) continue;
    const digest = digestMemory(raw);
    if (enabled && digests[key] === digest) {
      out[key] = "（内容与上一轮一致，未变化）";
      continue;
    }
    digests[key] = digest;
    out[key] = clampMemoryFile(raw, maxBytes).content;
  }
  return out;
}

/**
 * 组装记忆注入内容：三个记忆文件 + 核心记忆（受保护原子事实）+ 与当前话题相关的记忆片段。
 * 短期对话由 pipeline 直接附带。
 *
 * @param digests 可选的增量注入快照；传入时会就地更新，调用方负责持久化。
 */
export function buildMemoryInjection(
  persona: Persona,
  userId: string,
  _now = Date.now(),
  query = "",
  digests?: MemoryFileDigests,
): { files: MemoryFiles; relevant?: string; core?: string } {
  const settings = settingsService.get();
  const raw = loadMemoryFiles(persona, userId);
  const files = digests
    ? incrementalMemoryFiles(raw, digests, settings.memoryFileMaxBytes, settings.memoryFileIncremental)
    : mapClamp(raw, settings.memoryFileMaxBytes);
  const core = buildCoreMemory(persona, userId);
  let relevant: string | undefined;
  if (query.trim()) {
    const hits = retrieveRelevantMemories(persona.id, userId, query, 4, []);
    if (hits.length) {
      relevant = hits.map((h) => `- (${h.sourceDate}) ${truncate(h.content, 240)}`).join("\n");
    }
  }
  return { files, relevant, core };
}

/** 无快照时的降级路径：仅按上限截断，不做增量判断。 */
function mapClamp(files: MemoryFiles, maxBytes: number): MemoryFiles {
  const out: MemoryFiles = {};
  if (files.memory) out.memory = clampMemoryFile(files.memory, maxBytes).content;
  if (files.user) out.user = clampMemoryFile(files.user, maxBytes).content;
  if (files.personaState) out.personaState = clampMemoryFile(files.personaState, maxBytes).content;
  return out;
}

/** 记忆类别 → 中文标签（用于核心记忆展示）。 */
export function kindLabel(kind: MemoryKind): string {
  switch (kind) {
    case "agreement":
      return "约定";
    case "preference":
      return "偏好";
    case "fact":
      return "事实";
    case "trivial":
      return "琐事";
    default:
      return "事件";
  }
}

/**
 * 核心记忆（受保护区）：pinned 或高重要性的原子事实。
 * 独立于记忆文件注入，即使文件被手动编辑冻结也不会丢失。
 */
export function buildCoreMemory(persona: Persona, userId: string): string | undefined {
  const settings = settingsService.get();
  const facts = memoryRepo.listCore(persona.id, userId, settings.memoryCoreImportance, settings.memoryCoreMaxFacts);
  if (!facts.length) return undefined;
  return facts.map((m) => `- [${kindLabel(m.kind)}] ${m.content}`).join("\n");
}

/**
 * 剪枝已浓缩进上层记忆的日记忆：只保留最近 memoryDailyRetainDays 天。
 * 原子事实（type=fact）不受影响，重要内容靠核心记忆长期保留。
 * 返回被删除的条数。
 */
export function pruneDailyMemories(persona: Persona, userId: string): number {
  const settings = settingsService.get();
  const retain = Math.max(1, settings.memoryDailyRetainDays);
  const cutoff = formatDate(addDays(new Date(), -retain));
  try {
    return memoryRepo.removeDailyBefore(persona.id, userId, cutoff);
  } catch (err) {
    logger.warn({ personaId: persona.id, userId, err: (err as Error).message }, "prune daily memory failed");
    return 0;
  }
}

export function listMemories(personaId: string, userId: string): Memory[] {
  return memoryRepo.listByUser(personaId, userId);
}

/** 读取用的文件名净化：剥离非法字符后仍须是安全的 `.md` 名字。 */
function safeReadName(name: string): string | null {
  const safe = String(name ?? "").replace(/[^a-zA-Z0-9_.-]/g, "");
  if (!safe || safe.includes("..") || !safe.endsWith(".md")) return null;
  return safe;
}

export function readMemoryFile(personaId: string, userId: string, name: string): string | null {
  const safe = safeReadName(name);
  if (!safe) return null;
  const override = memoryFileRepo.find(personaId, userId, safe);
  if (override?.userEdited) return override.content;
  const file = resolve(memoryDirPath(personaId, userId), safe);
  if (!existsSync(file)) return null;
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * 列出三个记忆文件。
 *
 * 这里**不再调用 `syncMemoryFiles`**：GET 请求不应该产生 `mkdir -p` + 落盘三个文件的副作用
 * （原先配合路径穿越等于「一个 GET 就能在任意目录建目录并写文件」）。
 * 落盘统一由写路径（手改保存 / AI 追加 / 每日记忆生成 / 注入前的读取）触发。
 */
export function listMemoryFiles(persona: Persona, userId: string): string[] {
  // B-05：只列白名单内的记忆文件。
  // 旧实现会把目录里任何 *.md（例如手工放的 notes.md）也列进来，但读/写/重置
  // 全都只认白名单 —— 下拉里出现一个点开就 400 的条目，属于自相矛盾。
  // 额外文件仍原样留在磁盘上，不受影响。
  void persona;
  void userId;
  return [...MEMORY_FILE_NAMES];
}

/** 用户手动保存记忆文件：落库标记为「手动编辑」，并同步写盘。只允许三个受管的记忆文件。 */
export function writeMemoryFile(persona: Persona, userId: string, name: string, content: string): void {
  if (!isMemoryFileName(name)) {
    throw new Error("只允许写入 MEMORY.md / USER.md / persona-state.md");
  }
  memoryFileRepo.save(persona.id, userId, name, content, true);
  writeFileSync(resolve(memoryDir(persona.id, userId), name), content, "utf8");
}

/** 放弃手动编辑，恢复为自动生成内容。 */
export function resetMemoryFile(persona: Persona, userId: string, name: string): string {
  if (!isMemoryFileName(name)) {
    throw new Error("只允许重置 MEMORY.md / USER.md / persona-state.md");
  }
  memoryFileRepo.save(persona.id, userId, name, "", false);
  syncMemoryFiles(persona, userId);
  return readMemoryFile(persona.id, userId, name) ?? "";
}

/** 拆分文件为「用户原文」与「AI 追加区」两部分（标记之前为用户原文）。 */
export function splitAppendRegion(content: string): { base: string; appended: string } {
  const idx = content.indexOf(APPEND_MARKER);
  if (idx === -1) return { base: content, appended: "" };
  return {
    base: content.slice(0, idx),
    appended: content.slice(idx + APPEND_MARKER.length),
  };
}

/** 把追加区文本按行规范化，去掉空行与重复行（保持首次出现顺序）。 */
export function normalizeAppendLines(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    const key = line.trim();
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  return out;
}

/**
 * 将 newContent 追加到记忆文件的 AI 追加区，不改动用户原文。
 * - 已在追加区或用户原文中出现过的行会被去重跳过；
 * - 若文件尚无追加区，则在用户原文之后补一个分隔标记；
 * - 返回本次新增的行数。
 */
export function appendToMemoryFile(
  persona: Persona,
  userId: string,
  name: string,
  newContent: string,
): number {
  if (!isMemoryFileName(name)) return 0;

  const current = readMemoryFile(persona.id, userId, name) ?? "";
  const { base, appended } = splitAppendRegion(current);

  const existingKeys = new Set(
    normalizeAppendLines(appended).map((l) => l.trim()),
  );
  for (const line of base.split("\n")) {
    const key = line.trim();
    if (key) existingKeys.add(key);
  }

  const fresh = normalizeAppendLines(newContent).filter((l) => !existingKeys.has(l.trim()));
  if (!fresh.length) return 0;

  const appendedLines = [...normalizeAppendLines(appended), ...fresh];
  const nextAppended = "\n" + appendedLines.join("\n") + "\n";
  const basePart = base.trimEnd();
  const next = `${basePart}\n\n${APPEND_MARKER}${nextAppended}`;

  const dir = memoryDir(persona.id, userId);
  writeFileSync(resolve(dir, name), next, "utf8");
  memoryFileRepo.saveAppended(persona.id, userId, name, next, basePart);
  return fresh.length;
}

/** 是否允许对该文件执行 AI 追加（需全局开关 + 文件级开关，且文件已被用户编辑过）。 */
export function canAppendMemoryFile(
  persona: Persona,
  userId: string,
  name: string,
  globalEnabled: boolean,
): boolean {
  if (!globalEnabled) return false;
  if (!isMemoryFileName(name)) return false;
  const record = memoryFileRepo.find(persona.id, userId, name);
  if (!record || !record.userEdited || !record.appendEnabled) return false;
  return true;
}

/** 为某个记忆文件设置「是否允许 AI 追加」。 */
export function setMemoryFileAppendEnabled(
  personaId: string,
  userId: string,
  name: string,
  enabled: boolean,
): boolean {
  if (!isMemoryFileName(name)) return false;
  memoryFileRepo.setAppendEnabled(personaId, userId, name, enabled);
  return true;
}

/**
 * 每日记忆生成后，把当日记忆追加进「允许追加」的记忆文件。
 * 生成内容按日期分节，追加时依赖 appendToMemoryFile 的行级去重避免重复。
 * 返回各文件新增行数，便于观测。
 */
export function appendDailyMemoryToFiles(
  persona: Persona,
  userId: string,
  sourceDate: string,
  dailyContent: string,
): Record<string, number> {
  const section = [`### ${sourceDate}`, dailyContent.trim()].join("\n");
  const result: Record<string, number> = {};
  for (const name of MEMORY_FILE_NAMES) {
    // 每日记忆默认只进 MEMORY.md；USER.md 由画像模板（profile-template.ts）负责，
    // persona-state.md 由各自开关控制。
    if (name !== "MEMORY.md") continue;
    if (!canAppendMemoryFile(persona, userId, name, true)) continue;
    try {
      const added = appendToMemoryFile(persona, userId, name, section);
      if (added > 0) result[name] = added;
    } catch (err) {
      logger.warn({ personaId: persona.id, userId, name, err: (err as Error).message }, "append daily memory failed");
    }
  }
  return result;
}

/** 约定类关键词：命中则记为 agreement，否则记为 fact。 */
const AGREEMENT_HINTS = /(约定|约好|说好|答应|承诺|计划|打算|纪念日|生日|下周|下次|以后|一起去)/;

/**
 * 会话超时后，把会话级长期记忆点迁移为受保护的核心记忆（pinned 原子事实）。
 * - 与已有 pinned/高重要性记忆内容完全相同的条目会被跳过，避免重复；
 * - 迁移成功后调用方应清空会话级 longTermPoints；
 * - 返回实际新增的条数。
 */
export function migrateSessionPoints(personaId: string, userId: string, points: string[]): number {
  const cleaned = Array.from(new Set(points.map((p) => p.trim()).filter(Boolean)));
  if (!cleaned.length) return 0;

  const existing = new Set(
    memoryRepo
      .listByUser(personaId, userId)
      .filter((m) => m.pinned || m.importance >= 8)
      .map((m) => m.content.trim()),
  );

  const sourceDate = formatDate(new Date());
  let added = 0;
  for (const point of cleaned) {
    if (existing.has(point)) continue;
    try {
      memoryRepo.create({
        personaId,
        userId,
        type: "fact",
        content: point,
        sourceDate,
        importance: 8,
        pinned: true,
        kind: AGREEMENT_HINTS.test(point) ? "agreement" : "fact",
        origin: "realtime",
      });
      existing.add(point);
      added += 1;
    } catch (err) {
      logger.warn({ personaId, userId, err: (err as Error).message }, "migrate session point failed");
    }
  }
  return added;
}
