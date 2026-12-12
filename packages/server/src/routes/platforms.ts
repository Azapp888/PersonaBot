import type { FastifyInstance } from "fastify";
import { platformManager } from "../platforms/manager";
import { logger } from "../logger";
import { RateLimiter } from "../utils/rateLimit";

/**
 * 平台 HTTP 回调入口（飞书 / 钉钉等）。
 *
 * 该路由不能要求管理后台登录态，平台服务器无法携带 Cookie；
 * 安全校验由各适配器完成（Verification Token、Encrypt Key、签名等）。
 * Bot ID 是不可猜测的随机串，也在一定程度上限制了枚举。
 *
 * 但「校验通过」不等于「可以无限打」：一条合法回调就会触发一次模型调用，
 * 回调 URL 因此是模型费用放大器。这里按 botId + 来源 IP 做基础限流，
 * 超限直接 429，避免被刷时把上游账单打爆（复用 utils/rateLimit.ts，不另造限流器）。
 */
const WEBHOOK_WINDOW_MS = 60_000;
const WEBHOOK_MAX_PER_MINUTE = 120;
const webhookLimiter = new RateLimiter({ windowMs: WEBHOOK_WINDOW_MS, max: WEBHOOK_MAX_PER_MINUTE });

export async function platformRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/platforms/:platform/:botId/events", async (request, reply) => {
    const { platform, botId } = request.params as { platform: string; botId: string };
    const limiterKey = `${botId}:${request.ip || "unknown"}`;
    if (!webhookLimiter.hit(limiterKey)) {
      const retryAfter = Math.ceil(webhookLimiter.retryAfterMs(limiterKey) / 1000);
      reply.header("Retry-After", String(retryAfter));
      logger.warn({ platform, botId, ip: request.ip }, "platform webhook rate limited");
      return reply.code(429).send({ error: "too_many_requests", message: "回调过于频繁，请稍后再试" });
    }
    try {
      const result = await platformManager.handleWebhook(
        platform,
        botId,
        request.body,
        request.headers as Record<string, string | string[] | undefined>,
      );
      return result ?? { ok: true };
    } catch (err) {
      const message = (err as Error).message;
      logger.warn({ platform, botId, err: message }, "platform webhook rejected");
      return reply.code(400).send({ error: "bad_request", message });
    }
  });
}
