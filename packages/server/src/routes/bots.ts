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
    if (!body?.name) {
      return reply.code(400).send({ error: "bad_request", message: "Bot 名称必填" });
    }
    const fields = resolveFields(body);
    const missing = missingField(fields.platform, fields, true);
    if (missing) return reply.code(400).send({ error: "bad_request", message: missing });

    const bot = botRepo.create({
      name: body.name,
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
    return { ok: true };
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
