import type { FastifyInstance } from "fastify";
import { platformManager } from "../platforms/manager";
import { logger } from "../logger";

/**
 * 平台 HTTP 回调入口（飞书 / 钉钉等）。
 *
 * 该路由不能要求管理后台登录态，平台服务器无法携带 Cookie；
 * 安全校验由各适配器完成（Verification Token、Encrypt Key、签名等）。
 * Bot ID 是不可猜测的随机串，也在一定程度上限制了枚举。
 */
export async function platformRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/platforms/:platform/:botId/events", async (request, reply) => {
    const { platform, botId } = request.params as { platform: string; botId: string };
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
