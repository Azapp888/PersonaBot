import type { FastifyInstance } from "fastify";
import { botRepo } from "../db/repos/bots";
import { platformTargetRepo } from "../db/repos/platform-targets";
import { personaRepo } from "../db/repos/personas";
import { modelRepo } from "../db/repos/models";
import { platformManager } from "../platforms/manager";
import { invalidateToken } from "../qq/token";
import { auditFromRequest } from "../audit/log";
import {
  PLATFORM_LIST,
  deriveAppId,
  getPlatformMeta,
  isBotPlatform,
  splitPlatformFields,
} from "../platforms/catalog";
import type { Bot, BotPlatform } from "../types";

function present(bot: Bot) {
  const meta = getPlatformMeta(bot.platform);
  const model = bot.modelId ? modelRepo.find(bot.modelId) : null;
  return {
    id: bot.id,
    name: bot.name,
    platform: bot.platform,
    platformLabel: meta.label,
    platformMode: meta.mode,
    appId: bot.appId,
    personaId: bot.personaId,
    personaName: bot.personaId ? personaRepo.find(bot.personaId)?.name ?? null : null,
    modelId: bot.modelId,
    modelName: model ? `${model.name}（${model.provider}/${model.modelId}）` : null,
    enabled: bot.enabled,
    agentEnabled: bot.agentEnabled,
    proactiveEnabled: bot.proactiveEnabled,
    proactiveMaxMessages: bot.proactiveMaxMessages,
    searchEnabled: bot.searchEnabled,
    searchProviderId: bot.searchProviderId,
    clientSecretSet: !!bot.clientSecret,
    configSet: Object.keys(bot.config),
    callbackPath: meta.callbackPath ? meta.callbackPath.replace("{botId}", bot.id) : null,
    tokenExpiresAt: bot.tokenExpiresAt,
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
  };
}

interface ResolvedFields {
  platform: BotPlatform;
  appId: string;
  clientSecret: string;
  config: Record<string, string>;
}

/** 兼容两种提交方式：`fields` 扁平对象，或老的 appId/clientSecret/config 字段。 */
function resolveFields(body: any, existing?: Bot): ResolvedFields {
  const platform: BotPlatform = isBotPlatform(body?.platform)
    ? body.platform
    : existing?.platform ?? "qq";
  const raw: Record<string, unknown> =
    body?.fields && typeof body.fields === "object"
      ? body.fields
      : {
          appId: body?.appId,
          clientSecret: body?.clientSecret,
          ...(body?.config && typeof body.config === "object" ? body.config : {}),
        };
  const split = splitPlatformFields(raw);
  return {
    platform,
    appId: deriveAppId(platform, split.appId, split.clientSecret),
    clientSecret: split.clientSecret,
    config: split.config,
  };
}

/** A-09：名称 trim 后非空且 ≤64（与角色名一致）。旧实现只判 falsy，"   " 与 300 字符都能存。 */
export function validateBotName(raw: unknown): string | null {
  if (typeof raw !== "string") return "Bot 名称必填";
  const name = raw.trim();
  if (!name) return "Bot 名称必填";
  if (name.length > 64) return "Bot 名称过长（上限 64 字符）";
  return null;
}

/** A-09：非法 platform 必须明确报错，而不是静默回退成 qq 再报「AppID 必填」。 */
export function validatePlatformField(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null; // 创建时缺失仍由必填项校验兜住
  if (typeof raw !== "string") return "platform 必须是字符串";
  if (!isBotPlatform(raw)) return `不支持的平台：${raw}`;
  return null;
}

/** A-09：appId/clientSecret 必须是字符串（旧实现传对象也放行并标成"已配置"）。 */
export function validateSecretFields(body: any): string | null {
  for (const key of ["appId", "clientSecret"] as const) {
    const value = body?.[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") return `${key} 必须是字符串`;
  }
  const fields = body?.fields;
  if (fields && typeof fields === "object") {
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined || value === null) continue;
      if (typeof value !== "string") return `fields.${key} 必须是字符串`;
    }
  }
  return null;
}

/** A-09：personaId 非空时必须指向真实角色。 */
export function validatePersonaRef(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return "personaId 必须是字符串";
  if (!personaRepo.find(raw)) return "绑定的角色不存在";
  return null;
}

/** A-09：proactiveMaxMessages 限 1–10（负数/0/999999 都没有语义）。 */
export function validateProactiveMax(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(n)) return "proactiveMaxMessages 必须是整数";
  if (n < 1 || n > 10) return "proactiveMaxMessages 必须在 1–10 之间";
  return null;
}

function missingField(platform: BotPlatform, fields: ResolvedFields, isCreate: boolean, existing?: Bot): string | null {
  const meta = getPlatformMeta(platform);
  for (const field of meta.fields) {
    if (!field.required) continue;
    const provided =
      field.key === "appId"
        ? fields.appId
        : field.key === "clientSecret"
          ? fields.clientSecret
          : fields.config[field.key];
    if (provided) continue;
    // 编辑时留空表示沿用旧值，只要旧值存在就不算缺失。
    if (!isCreate && existing) {
      const oldValue =
        field.key === "appId" ? existing.appId : field.key === "clientSecret" ? existing.clientSecret : existing.config[field.key];
      if (oldValue) continue;
    }
    return `${field.label} 必填`;
  }
  return null;
}

export async function botRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/bots/platforms", { preHandler: [app.authenticate] }, async () => {
    return { items: PLATFORM_LIST };
  });

  app.get("/api/bots", { preHandler: [app.authenticate] }, async () => {
    return botRepo.list().map(present);
  });

  app.get("/api/bots/status", { preHandler: [app.authenticate] }, async () => {
    const statuses = new Map(platformManager.getStatuses().map((s) => [s.botId, s]));
    return botRepo.list().map((bot) => {
      const status = statuses.get(bot.id);
      return {
        ...present(bot),
        gatewayState: status?.state ?? (bot.enabled ? "stopped" : "disabled"),
        lastError: status?.lastError ?? null,
        connectedAt: status?.connectedAt ?? null,
      };
    });
  });

  app.post("/api/bots", { preHandler: [app.authenticate] }, async (request, reply) => {
    const body = request.body as any;
    const nameError = validateBotName(body?.name);
    if (nameError) {
      return reply.code(400).send({ error: "bad_request", message: nameError });
    }
    const platformError = validatePlatformField(body?.platform);
    if (platformError) {
      return reply.code(400).send({ error: "bad_request", message: platformError });
    }
    const secretTypeError = validateSecretFields(body);
    if (secretTypeError) {
      return reply.code(400).send({ error: "bad_request", message: secretTypeError });
    }
    const fields = resolveFields(body);
    const missing = missingField(fields.platform, fields, true);
    if (missing) return reply.code(400).send({ error: "bad_request", message: missing });
    const personaError = validatePersonaRef(body.personaId);
    if (personaError) {
      return reply.code(400).send({ error: "bad_request", message: personaError });
    }
    const proactiveError = validateProactiveMax(body.proactiveMaxMessages);
    if (proactiveError) {
      return reply.code(400).send({ error: "bad_request", message: proactiveError });
    }

    const bot = botRepo.create({
      name: String(body.name).trim(),
      platform: fields.platform,
      appId: fields.appId,
      clientSecret: fields.clientSecret,
      config: fields.config,
      personaId: body.personaId ?? null,
      modelId: body.modelId ?? null,
      enabled: body.enabled !== false,
      agentEnabled: body.agentEnabled === true,
      proactiveEnabled: body.proactiveEnabled === true,
      proactiveMaxMessages: body.proactiveMaxMessages,
      searchEnabled: body.searchEnabled === true,
      searchProviderId: body.searchProviderId ?? null,
    });
    auditFromRequest(request, "bot.create", bot.id, {
      name: bot.name,
      platform: bot.platform,
      appId: bot.appId,
      enabled: bot.enabled,
    });
    if (bot.enabled) await platformManager.startBot(bot);
    return present(bot);
  });

  app.put("/api/bots/:id", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as any;
    const existing = botRepo.find(id);
    if (!existing) return reply.code(404).send({ error: "not_found" });
    const fields = resolveFields(body, existing);
    const missing = missingField(fields.platform, fields, false, existing);
    if (missing) return reply.code(400).send({ error: "bad_request", message: missing });

    const bot = botRepo.update(id, {
      name: body.name,
      platform: fields.platform,
      appId: fields.appId || undefined,
      clientSecret: fields.clientSecret || undefined,
      config: Object.keys(fields.config).length ? fields.config : undefined,
      personaId: body.personaId,
      modelId: body.modelId,
      enabled: body.enabled,
      agentEnabled: body.agentEnabled,
      proactiveEnabled: body.proactiveEnabled,
      proactiveMaxMessages: body.proactiveMaxMessages,
      searchEnabled: body.searchEnabled,
      searchProviderId: body.searchProviderId,
    });
    const fresh = botRepo.find(id)!;
    auditFromRequest(request, "bot.update", id, {
      name: fresh.name,
      platform: fresh.platform,
      agentEnabled: fresh.agentEnabled,
      enabled: fresh.enabled,
      secretChanged: !!fields.clientSecret,
      configChanged: Object.keys(fields.config).length > 0,
    });
    if (fields.clientSecret) invalidateToken(id);
    await platformManager.restartBot(fresh);
    return present(fresh);
  });

  app.post("/api/bots/:id/toggle", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const bot = botRepo.find(id);
    if (!bot) return reply.code(404).send({ error: "not_found" });
    const updated = botRepo.update(id, { enabled: !bot.enabled })!;
    auditFromRequest(request, "bot.toggle", id, { enabled: updated.enabled });
    await platformManager.restartBot(updated);
    return present(updated);
  });

  app.post("/api/bots/:id/restart", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const bot = botRepo.find(id);
    if (!bot) return reply.code(404).send({ error: "not_found" });
    invalidateToken(id);
    auditFromRequest(request, "bot.restart", id, { name: bot.name, platform: bot.platform });
    await platformManager.restartBot(bot);
    // A-15：返回真实结果而不是无条件的 ok:true。
    // 旧实现对已处于 error 的 Bot 也回 {ok:true}，管理员会误以为重启生效。
    const status = platformManager.getStatuses().find((s) => s.botId === id);
    const state = status?.state ?? (bot.enabled ? "stopped" : "disabled");
    if (state === "error") {
      return reply.code(502).send({
        ok: false,
        gatewayState: state,
        lastError: status?.lastError ?? null,
        message: "重启后适配器仍处于错误状态",
      });
    }
    return { ok: true, gatewayState: state };
  });

  app.delete("/api/bots/:id", { preHandler: [app.authenticate] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = botRepo.find(id);
    platformManager.stopBot(id);
    invalidateToken(id);
    botRepo.remove(id);
    platformTargetRepo.remove(id);
    auditFromRequest(request, "bot.delete", id, {
      name: existing?.name ?? null,
      platform: existing?.platform ?? null,
      appId: existing?.appId ?? null,
    });
    return { ok: true };
  });
}
