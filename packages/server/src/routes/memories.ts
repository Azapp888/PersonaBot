import type { FastifyInstance } from "fastify";
import { memoryRepo } from "../db/repos/memories";
import { conversationRepo } from "../db/repos/conversations";
import { personaRepo } from "../db/repos/personas";
import {
  generateBiweeklyMemory,
  generateDailyMemory,
  generateMonthlyMemory,
  generateThreeDayMemory,
} from "../memory/summarizer";
import { listMemoryFiles, readMemoryFile, resetMemoryFile, setMemoryFileAppendEnabled, syncMemoryFiles, writeMemoryFile, assertSafePathSegment, isMemoryFileName } from "../memory/service";
import { memoryFileRepo } from "../db/repos/memoryFiles";
import { analyzeImportedText, persistImported } from "../memory/importer";
import { MEMORY_TEMPLATE, reorganizeMemoryWithTemplate } from "../memory/template";
import { PROFILE_FILE, PROFILE_SECTIONS, PROFILE_TEMPLATE, refreshProfileTemplate } from "../memory/profile-template";
import type { MemoryKind, MemoryType } from "../types";
import { addDays, formatDate } from "../utils/id";

/** 记忆导入的输入上限：单次最多 200KB、最多切 20 块，避免一次请求打爆上游调用次数与账单。 */
const MAX_IMPORT_BYTES = 200_000;
const MAX_IMPORT_CHARS = 120_000;

/**
 * 校验 personaId / userId 是否可作为目录名使用。
 * 返回错误文案；合法时返回 null。以前这两个值直接进 `resolve()`，`../..` 就能穿越到任意目录。
 */
function invalidPathIds(personaId: string | undefined, userId: string | undefined): string | null {
  try {
    assertSafePathSegment(personaId ?? "", "角色 ID");
    assertSafePathSegment(userId ?? "", "用户 ID");
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

/**
 * 解析手动触发的 date 参数（YYYY-MM-DD）。
 * 返回 Date 表示指定日期；null 表示未传（调用方决定默认值）；"invalid" 表示格式非法。
 *
 * 用本地时区构造 00:00，与 generateDailyMemory 内部 setHours(0,0,0,0) 的口径一致。
 */
export function parseTriggerDate(raw: unknown): Date | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return "invalid";
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!m) return "invalid";
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(year, month - 1, day);
  // 拒绝 2026-02-31 这类会被 Date 自动进位的日期
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return "invalid";
  return d;
}

export async function memoryRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/memories", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { personaId, userId } = request.query as { personaId?: string; userId?: string };
    if (!personaId) return reply.code(400).send({ error: "bad_request", message: "personaId 必填" });
    if (userId) return memoryRepo.listByUser(personaId, userId);
    return memoryRepo.listByPersona(personaId);
  });

  app.get("/api/memories/users", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { personaId } = request.query as { personaId?: string };
    if (!personaId) return reply.code(400).send({ error: "bad_request", message: "personaId 必填" });
    const set = new Set<string>(memoryRepo.distinctUsers(personaId));
    for (const conv of conversationRepo.listByPersona(personaId)) set.add(conv.userId);
    return [...set];
  });

  /**
   * 记忆时间线：按日期分组返回，支持类型 / 类别 / 来源 / 重要性 / 仅永久保留 / 最近天数筛选。
   * 供后台时间线视图与人工修正（编辑内容、重要性、置顶、类别）使用。
   */
  app.get("/api/memories/timeline", { preHandler: [app.authenticate] }, async (request, reply) => {
    const query = request.query as {
      personaId?: string;
      userId?: string;
      type?: string;
      kind?: string;
      origin?: string;
      minImportance?: string;
      pinned?: string;
      days?: string;
      limit?: string;
    };
    if (!query.personaId) return reply.code(400).send({ error: "bad_request", message: "personaId 必填" });

    const split = (value?: string) =>
      (value ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

    const types = split(query.type) as MemoryType[];
    const kinds = split(query.kind) as MemoryKind[];
    const origins = split(query.origin).filter((o) => o === "daily" || o === "realtime") as ("daily" | "realtime")[];
    const days = query.days ? Number(query.days) : 0;
    const since = Number.isFinite(days) && days > 0 ? formatDate(addDays(new Date(), -(days - 1))) : undefined;
    const minImportance = query.minImportance ? Number(query.minImportance) : undefined;
    const limit = query.limit ? Number(query.limit) : 1000;

    const result = memoryRepo.timeline({
      personaId: query.personaId,
      userId: query.userId || undefined,
      types: types.length ? types : undefined,
      kinds: kinds.length ? kinds : undefined,
      origins: origins.length ? origins : undefined,
      minImportance: Number.isFinite(minImportance as number) ? (minImportance as number) : undefined,
      pinnedOnly: query.pinned === "1" || query.pinned === "true",
      since,
      limit: Number.isFinite(limit) ? limit : 1000,
    });
    return { ...result, filters: { since: since ?? null, days: days > 0 ? days : null } };
  });

  app.post("/api/memories/trigger", { preHandler: [app.authenticate] }, async (request, reply) => {
    const body = request.body as
      | { personaId?: string; userId?: string; type?: MemoryType; date?: string }
      | undefined;
    if (!body?.personaId || !body?.userId) {
      return reply.code(400).send({ error: "bad_request", message: "personaId/userId 必填" });
    }
    const idError = invalidPathIds(body.personaId, body.userId);
    if (idError) return reply.code(400).send({ error: "bad_request", message: idError });
    const persona = personaRepo.find(body.personaId);
    if (!persona) return reply.code(404).send({ error: "not_found" });
    const type = body.type ?? "daily";
    // 手动触发时的日记忆日期窗口：
    // - 显式传 date（YYYY-MM-DD）→ 那天
    // - 不传 → **今天**（手动按钮的语义是「把当前的对话总结掉」，不是「结算昨天」）
    // 注意：cron 自动总结仍然显式传 addDays(new Date(), -1)（scheduler.ts:46），不受这里影响。
    const parsedDate = parseTriggerDate(body.date);
    if (parsedDate === "invalid") {
      return reply.code(400).send({ error: "bad_request", message: "date 必须是 YYYY-MM-DD" });
    }
    let content: string | null = null;
    if (type === "daily") content = await generateDailyMemory(persona, body.userId, parsedDate ?? new Date());
    else if (type === "three_day") content = await generateThreeDayMemory(persona, body.userId);
    else if (type === "biweekly") content = await generateBiweeklyMemory(persona, body.userId);
    else content = await generateMonthlyMemory(persona, body.userId);
    syncMemoryFiles(persona, body.userId);
    if (content === null) return { ok: false, message: "没有可总结的聊天记录" };
    return { ok: true, type, content };
  });

  /** 固定记忆模板：所有角色共用的一套记忆档案骨架。 */
  app.get("/api/memories/template", { preHandler: [app.authenticate] }, async () => ({
    name: "MEMORY.md",
    template: MEMORY_TEMPLATE,
    sections: [...PROFILE_SECTIONS],
  }));

  /** 记忆 + 用户画像模板（USER.md 的骨架，AI 生成与用户编辑都以它为准）。 */
  app.get("/api/memories/profile-template", { preHandler: [app.authenticate] }, async () => ({
    name: PROFILE_FILE,
    template: PROFILE_TEMPLATE,
    sections: [...PROFILE_SECTIONS],
  }));

  /**
   * 按模板刷新用户画像：AI 主写，用户改过的行保留。
   * preview 默认 true，只返回结果供预览；传 false 才写盘。
   */
  app.post("/api/memories/profile-template/apply", { preHandler: [app.authenticate] }, async (request, reply) => {
    const body = request.body as { personaId?: string; userId?: string; preview?: boolean } | undefined;
    if (!body?.personaId || !body?.userId) {
      return reply.code(400).send({ error: "bad_request", message: "personaId / userId 必填" });
    }
    const idError = invalidPathIds(body.personaId, body.userId);
    if (idError) return reply.code(400).send({ error: "bad_request", message: idError });
    const persona = personaRepo.find(body.personaId);
    if (!persona) return reply.code(404).send({ error: "not_found", message: "角色不存在" });
    const result = await refreshProfileTemplate(persona, body.userId, { preview: body.preview !== false });
    if (!result.ok && !result.content) {
      return reply.code(502).send({ error: "upstream_error", message: result.reason ?? "生成失败" });
    }
    return { name: PROFILE_FILE, preview: body.preview !== false, ...result };
  });

  /**
   * 用 AI 按固定模板整理记忆文件。
   * preview 默认 true：只返回整理结果供预览，用户确认后再写盘。
   */
  app.post("/api/memories/template/apply", { preHandler: [app.authenticate] }, async (request, reply) => {
    const body = request.body as { personaId?: string; userId?: string; preview?: boolean } | undefined;
    if (!body?.personaId || !body?.userId) {
      return reply.code(400).send({ error: "bad_request", message: "personaId / userId 必填" });
    }
    const idError = invalidPathIds(body.personaId, body.userId);
    if (idError) return reply.code(400).send({ error: "bad_request", message: idError });
    const persona = personaRepo.find(body.personaId);
    if (!persona) return reply.code(404).send({ error: "not_found", message: "角色不存在" });
    try {
      const result = await reorganizeMemoryWithTemplate(persona, body.userId, { preview: body.preview !== false });
      return { ok: true, ...result };
    } catch (err) {
      return reply.code(502).send({ error: "upstream_error", message: (err as Error).message });
    }
  });

  app.post("/api/memories/import", { preHandler: [app.authenticate] }, async (request, reply) => {
    const body = request.body as { personaId?: string; userId?: string; filename?: string; content?: string } | undefined;
    if (!body?.personaId || !body?.userId || !body?.content?.trim()) {
      return reply.code(400).send({ error: "bad_request", message: "personaId / userId / content 必填" });
    }
    const idError = invalidPathIds(body.personaId, body.userId);
    if (idError) return reply.code(400).send({ error: "bad_request", message: idError });
    if (Buffer.byteLength(body.content, "utf8") > MAX_IMPORT_BYTES || body.content.length > MAX_IMPORT_CHARS) {
      return reply.code(413).send({
        error: "payload_too_large",
        message: `导入内容过大：单次最多 ${MAX_IMPORT_BYTES} 字节 / ${MAX_IMPORT_CHARS} 字符`,
      });
    }
    const persona = personaRepo.find(body.personaId);
    if (!persona) return reply.code(404).send({ error: "not_found", message: "角色不存在" });
    const filename = (body.filename ?? "memory.txt").slice(0, 120);
    const entries = await analyzeImportedText(persona, body.userId, filename, body.content);
    if (!entries.length) return { ok: false, created: 0, entries: [], message: "未解析出有效记忆" };
    const created = persistImported(persona.id, body.userId, entries);
    syncMemoryFiles(persona, body.userId);
    return { ok: true, created, entries };
  });

  app.put("/api/memories/:id", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { content?: string; importance?: number; pinned?: boolean; kind?: MemoryKind } | undefined;
    if (body?.content === undefined && body?.importance === undefined && body?.pinned === undefined && body?.kind === undefined) {
      return reply.code(400).send({ error: "bad_request", message: "至少需要提供 content / importance / pinned / kind 之一" });
    }
    if (!memoryRepo.find(id)) return reply.code(404).send({ error: "not_found" });
    memoryRepo.updateMeta(id, {
      content: body?.content,
      importance: body?.importance,
      pinned: body?.pinned,
      kind: body?.kind,
    });
    return { ok: true };
  });

  app.delete("/api/memories/:id", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!memoryRepo.find(id)) return reply.code(404).send({ error: "not_found" });
    memoryRepo.remove(id);
    return { ok: true };
  });

  app.get("/api/memories/files", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { personaId, userId } = request.query as { personaId?: string; userId?: string };
    if (!personaId || !userId) return reply.code(400).send({ error: "bad_request" });
    const idError = invalidPathIds(personaId, userId);
    if (idError) return reply.code(400).send({ error: "bad_request", message: idError });
    const persona = personaRepo.find(personaId);
    if (!persona) return reply.code(404).send({ error: "not_found" });
    return listMemoryFiles(persona, userId);
  });

  app.get("/api/memories/file", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { personaId, userId, name } = request.query as { personaId?: string; userId?: string; name?: string };
    if (!personaId || !userId || !name) return reply.code(400).send({ error: "bad_request" });
    const idError = invalidPathIds(personaId, userId);
    if (idError) return reply.code(400).send({ error: "bad_request", message: idError });
    // B-05：读与写用同一份白名单。
    // 旧行为能读任意 *.md（例如目录里手工放的 notes.md），但 PUT 会 400 ——
    // 同一份文件"能读不能写"，前端无法判断它到底算不算记忆文件。
    if (!isMemoryFileName(name)) {
      return reply.code(400).send({
        error: "bad_request",
        message: "只允许读取 MEMORY.md / USER.md / persona-state.md（其它 .md 不属于记忆文件）",
      });
    }
    const content = readMemoryFile(personaId, userId, name);
    if (content === null) return reply.code(404).send({ error: "not_found" });
    const override = memoryFileRepo.find(personaId, userId, name);
    return {
      name,
      content,
      userEdited: override?.userEdited ?? false,
      appendEnabled: override?.appendEnabled ?? false,
    };
  });

  app.put("/api/memories/file", { preHandler: [app.authenticate] }, async (request, reply) => {
    const body = request.body as { personaId?: string; userId?: string; name?: string; content?: string } | undefined;
    if (!body?.personaId || !body?.userId || !body?.name || body?.content === undefined) {
      return reply.code(400).send({ error: "bad_request", message: "personaId / userId / name / content 必填" });
    }
    const idError = invalidPathIds(body.personaId, body.userId);
    if (idError) return reply.code(400).send({ error: "bad_request", message: idError });
    const persona = personaRepo.find(body.personaId);
    if (!persona) return reply.code(404).send({ error: "not_found", message: "角色不存在" });
    if (!isMemoryFileName(body.name)) {
      return reply.code(400).send({ error: "bad_request", message: "只允许写入 MEMORY.md / USER.md / persona-state.md" });
    }
    writeMemoryFile(persona, body.userId, body.name, body.content);
    return { ok: true, name: body.name, userEdited: true };
  });

  app.post("/api/memories/file/reset", { preHandler: [app.authenticate] }, async (request, reply) => {
    const body = request.body as { personaId?: string; userId?: string; name?: string } | undefined;
    if (!body?.personaId || !body?.userId || !body?.name) {
      return reply.code(400).send({ error: "bad_request", message: "personaId / userId / name 必填" });
    }
    const idError = invalidPathIds(body.personaId, body.userId);
    if (idError) return reply.code(400).send({ error: "bad_request", message: idError });
    const persona = personaRepo.find(body.personaId);
    if (!persona) return reply.code(404).send({ error: "not_found", message: "角色不存在" });
    if (!isMemoryFileName(body.name)) {
      return reply.code(400).send({ error: "bad_request", message: "只允许重置 MEMORY.md / USER.md / persona-state.md" });
    }
    const content = resetMemoryFile(persona, body.userId, body.name);
    return { ok: true, name: body.name, content, userEdited: false };
  });

  // 设置某个记忆文件是否允许 AI 自动追加（需全局开关同时开启）
  app.put("/api/memories/file/append", { preHandler: [app.authenticate] }, async (request, reply) => {
    const body = request.body as { personaId?: string; userId?: string; name?: string; enabled?: boolean } | undefined;
    if (!body?.personaId || !body?.userId || !body?.name) {
      return reply.code(400).send({ error: "bad_request", message: "personaId / userId / name 必填" });
    }
    const idError = invalidPathIds(body.personaId, body.userId);
    if (idError) return reply.code(400).send({ error: "bad_request", message: idError });
    if (!isMemoryFileName(body.name)) {
      return reply.code(400).send({ error: "bad_request", message: "只允许操作 MEMORY.md / USER.md / persona-state.md" });
    }
    const persona = personaRepo.find(body.personaId);
    if (!persona) return reply.code(404).send({ error: "not_found", message: "角色不存在" });
    setMemoryFileAppendEnabled(body.personaId, body.userId, body.name, body.enabled === true);
    return { ok: true, name: body.name, appendEnabled: body.enabled === true };
  });
}
