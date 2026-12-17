import type { FastifyInstance } from "fastify";
import { runProactiveCycle, runDailyGreetings } from "../proactive/service";
import { platformManager } from "../platforms/manager";
import { messagePipeline } from "../pipeline/message-pipeline";
import { logger } from "../logger";
import { systemClock } from "../utils/clock";
import { settingsService } from "../settings/service";
import { checkUpdate, applyUpdate, updateRepoRoot, resolveMirrorForUpdate } from "../updater/service";
import { detectRegion } from "../updater/region";

/** 同一时刻只允许一个一键更新在跑（并发更新会在同一工作区互相踩）。 */
let updateInProgress = false;

export async function systemRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/system/time", { preHandler: [app.authenticate] }, async (request) => {
    const { tz } = request.query as { tz?: string };
    return systemClock.snapshot(tz || settingsService.get().timezone);
  });

  app.post("/api/system/proactive/run", { preHandler: [app.authenticate] }, async () => {
    const result = await runProactiveCycle(true);
    return { ok: true, ...result };
  });

  app.post("/api/system/daily/run", { preHandler: [app.authenticate] }, async () => {
    const result = await runDailyGreetings(true);
    return { ok: true, ...result };
  });

  app.post("/api/system/tokens/refresh", { preHandler: [app.authenticate] }, async () => {
    await platformManager.refreshTokens();
    return { ok: true };
  });

  app.post("/api/system/bots/reload", { preHandler: [app.authenticate] }, async () => {
    await platformManager.reload();
    return { ok: true, statuses: platformManager.getStatuses() };
  });

  app.get("/api/system/pipeline", { preHandler: [app.authenticate] }, async () => {
    return { activeBatches: messagePipeline.activeCount() };
  });

  app.get("/api/system/update/check", { preHandler: [app.authenticate] }, async () => {
    return checkUpdate();
  });

  app.post("/api/system/update/apply", { preHandler: [app.authenticate] }, async () => {
    const result = await applyUpdate({ autoRestart: false });
    return result;
  });

  /**
   * 一键更新（流式进度）：SSE 推送每一步的进度，前端全屏进度条据此渲染。
   * 构建成功后自动重启进程（由 systemd / pm2 / docker 重启策略拉起）。
   *
   * 同一时刻只允许一个更新在跑：并发更新会在同一个工作区里互相踩。
   */
  app.get("/api/system/update/stream", { preHandler: [app.authenticate] }, async (request, reply) => {
    if (updateInProgress) {
      return reply.code(409).send({ error: "conflict", message: "已有更新在进行中" });
    }
    updateInProgress = true;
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
    const send = (event: unknown) => {
      try {
        reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        // 客户端已断开：更新继续执行，只是不再推送
      }
    };
    const heartbeat = setInterval(() => {
      try {
        reply.raw.write(": ping\n\n");
      } catch {
        /* ignore */
      }
    }, 15000);
    try {
      await applyUpdate({ onEvent: send, autoRestart: true });
    } catch (err) {
      send({ type: "done", percent: 100, result: { ok: false, message: (err as Error).message, restartRequired: false, guidance: null } });
    } finally {
      clearInterval(heartbeat);
      updateInProgress = false;
      try {
        reply.raw.end();
      } catch {
        /* ignore */
      }
    }
  });

  /** 部署地域与更新镜像：后台展示「会从哪个源更新」，也可强制重新检测。 */
  app.get("/api/system/update/region", { preHandler: [app.authenticate] }, async (request) => {
    const { force } = request.query as { force?: string };
    const region = await detectRegion({ force: force === "1" || force === "true" });
    const { mirror } = await resolveMirrorForUpdate({ region });
    return { region, mirror };
  });

  app.get("/api/system/update/version", { preHandler: [app.authenticate] }, async () => {
    return {
      repoRoot: updateRepoRoot(),
      nodeVersion: process.version,
      version: process.env.npm_package_version ?? null,
    };
  });

  app.get("/api/health", async () => {
    logger.debug("health check");
    return { ok: true, ts: Date.now() };
  });
}
