import type { FastifyInstance } from "fastify";
import { personaRepo } from "../db/repos/personas";
import { userIdentityRepo } from "../db/repos/user-identities";
import { scheduleRepo } from "../db/repos/schedules";
import { messagePipeline } from "../pipeline/message-pipeline";
import type { StreamEvent } from "../pipeline/stream-events";
import { buildStablePrefix } from "../persona/prompt";
import { checkPersonaConsistency } from "../persona/consistency";
import { generateDailySchedule } from "../memory/schedule";
import { assertSafePathSegment } from "../memory/service";
import { auditFromRequest } from "../audit/log";
import { formatDate } from "../utils/id";
import type { ScheduleSegment } from "../types";

export async function personaRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/personas", { preHandler: [app.authenticate] }, async () => personaRepo.list());

  app.get("/api/personas/:id", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const persona = personaRepo.find(id);
    if (!persona) return reply.code(404).send({ error: "not_found" });
    return persona;
  });

  app.get("/api/personas/:id/prefix", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const persona = personaRepo.find(id);
    if (!persona) return reply.code(404).send({ error: "not_found" });
    return { prefix: buildStablePrefix(persona) };
  });

  // 人格一致性校验：静态检查设定是否自洽、信息是否完整
  app.get("/api/personas/:id/consistency", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const persona = personaRepo.find(id);
    if (!persona) return reply.code(404).send({ error: "not_found" });
    return checkPersonaConsistency(persona);
  });

  // 读取角色某天日程（默认今天）
  app.get("/api/personas/:id/schedule", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { date } = request.query as { date?: string };
    const persona = personaRepo.find(id);
    if (!persona) return reply.code(404).send({ error: "not_found" });
    return scheduleRepo.find(id, date || formatDate()) ?? { personaId: id, date: date || formatDate(), segments: [], createdAt: 0 };
  });

  // 手动重新生成角色某天日程
  app.post("/api/personas/:id/schedule/generate", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { date?: string } | undefined;
    const persona = personaRepo.find(id);
    if (!persona) return reply.code(404).send({ error: "not_found" });
    const schedule = await generateDailySchedule(persona, body?.date || formatDate());
    if (!schedule) return reply.code(400).send({ error: "generate_failed", message: "日程生成失败，请检查模型配置" });
    return schedule;
  });

  // 手动编辑角色某天日程
  app.put("/api/personas/:id/schedule", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { date?: string; segments?: ScheduleSegment[] } | undefined;
    const persona = personaRepo.find(id);
    if (!persona) return reply.code(404).send({ error: "not_found" });
    if (!Array.isArray(body?.segments)) return reply.code(400).send({ error: "bad_request", message: "segments 必填" });
    const date = body?.date || formatDate();
    return scheduleRepo.upsert(id, date, body.segments);
  });

  app.post("/api/personas", { preHandler: [app.authenticate] }, async (request, reply) => {
    const body = request.body as any;
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name) return reply.code(400).send({ error: "bad_request", message: "name 必填" });
    if (name.length > 64) return reply.code(400).send({ error: "bad_request", message: "name 过长（上限 64 字符）" });
    // 角色是后续提示词构建与前端渲染的输入：字段缺失会一路崩到 UI（白屏）与回复生成，
    // 因此在入库前补齐结构，而不是让 null 落库。
    const persona = personaRepo.create({
      ...body,
      name,
      personality: {
        traits: Array.isArray(body?.personality?.traits) ? body.personality.traits : [],
        speakingStyle: typeof body?.personality?.speakingStyle === "string" ? body.personality.speakingStyle : "",
        catchphrases: Array.isArray(body?.personality?.catchphrases) ? body.personality.catchphrases : [],
        emotionalTendency:
          typeof body?.personality?.emotionalTendency === "string" ? body.personality.emotionalTendency : "",
        canPaint: body?.personality?.canPaint === true,
      },
      skills: Array.isArray(body?.skills) ? body.skills : [],
      commands: Array.isArray(body?.commands) ? body.commands : [],
    });
    auditFromRequest(request, "persona.create", persona.id, { name: persona.name });
    return persona;
  });

  app.put("/api/personas/:id", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as any;
    const persona = personaRepo.update(id, body);
    if (!persona) return reply.code(404).send({ error: "not_found" });
    auditFromRequest(request, "persona.update", id, { name: persona.name });
    return persona;
  });

  app.delete("/api/personas/:id", { preHandler: [app.authenticate] }, async (request) => {
    const { id } = request.params as { id: string };
    const existing = personaRepo.find(id);
    personaRepo.remove(id);
    auditFromRequest(request, "persona.delete", id, { name: existing?.name ?? null });
    return { ok: true };
  });

  // 用户层身份：昵称/真名/关系/称呼权限/边界，按 (personaId, userId) 隔离。
  app.get("/api/personas/:id/users", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!personaRepo.find(id)) return reply.code(404).send({ error: "not_found" });
    return userIdentityRepo.listByPersona(id);
  });

  app.get("/api/personas/:id/users/:userId/identity", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id, userId } = request.params as { id: string; userId: string };
    if (!personaRepo.find(id)) return reply.code(404).send({ error: "not_found" });
    return userIdentityRepo.find(id, userId) ?? null;
  });

  app.put("/api/personas/:id/users/:userId/identity", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id, userId } = request.params as { id: string; userId: string };
    if (!personaRepo.find(id)) return reply.code(404).send({ error: "not_found" });
    const body = request.body as Partial<{
      nickname: string;
      realName: string;
      relationship: string;
      addressPreference: string;
      boundaries: string;
    }> | undefined;
    if (!body) return reply.code(400).send({ error: "bad_request", message: "body 必填" });
    return userIdentityRepo.upsert({ personaId: id, userId, ...body });
  });

  app.delete("/api/personas/:id/users/:userId/identity", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id, userId } = request.params as { id: string; userId: string };
    if (!personaRepo.find(id)) return reply.code(404).send({ error: "not_found" });
    userIdentityRepo.remove(id, userId);
    return { ok: true };
  });

  // 本地模拟（流式）：SSE 推送 delta / first-bubble / done / stop，前端可即时显示并感知中断。
  app.post("/api/personas/:id/simulate/stream", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { userId?: string; message?: string; dryRun?: boolean } | undefined;
    if (!body?.message) return reply.code(400).send({ error: "bad_request", message: "message 必填" });
    const simUserId = body.userId || "sim-user";
    try {
      // 模拟端点同样会把 userId 拼进记忆目录，必须按同一套路径规则校验
      assertSafePathSegment(simUserId, "模拟用户 ID");
    } catch (err) {
      return reply.code(400).send({ error: "bad_request", message: (err as Error).message });
    }

    reply.hijack();
    // hijack 之后 onSend 钩子不再执行，安全响应头在这里补齐
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    });
    const send = (event: StreamEvent) => {
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    try {
      // 模拟默认草稿模式：只生成回复，不写会话 / 统计 / 记忆，避免污染真实数据。
      await messagePipeline.simulateStream(id, simUserId, body.message, send, undefined, body.dryRun !== false);
    } catch (err) {
      send({ type: "stop", reason: (err as Error).message });
    } finally {
      reply.raw.end();
    }
  });

  // 本地模拟对话：不需要 QQ 凭据即可调试角色人格与记忆注入
  app.post("/api/personas/:id/simulate", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { userId?: string; message?: string; dryRun?: boolean } | undefined;
    if (!body?.message) return reply.code(400).send({ error: "bad_request", message: "message 必填" });
    const simUserId = body.userId || "sim-user";
    try {
      // 模拟端点同样会把 userId 拼进记忆目录，必须按同一套路径规则校验
      assertSafePathSegment(simUserId, "模拟用户 ID");
      const result = await messagePipeline.simulate(id, simUserId, body.message, body.dryRun !== false);
      return result;
    } catch (err) {
      return reply.code(400).send({ error: "simulate_failed", message: (err as Error).message });
    }
  });
}
