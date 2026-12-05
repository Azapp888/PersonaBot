import type { FastifyInstance } from "fastify";
import { setupService } from "../setup/service";
import { sysLog } from "../logging";

/**
 * 初始化引导接口。
 *
 * - `GET /api/setup/probe` 公开且只返回一个布尔值：登录页据此提示「首次使用」，
 *   前端守卫据此决定登录后是否强制进入引导，不泄露任何配置细节；
 * - 其余端点都需要登录态，因为会读到安全基线与已配置数量。
 */
export async function setupRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/setup/probe", async () => ({ initialized: setupService.isInitialized() }));

  app.get("/api/setup/status", { preHandler: [app.authenticate] }, async () => setupService.status());

  app.get("/api/setup/presets", { preHandler: [app.authenticate] }, async () => ({
    items: setupService.presets(),
  }));

  // 幂等：首次进入引导时把状态固化为 pending，避免「刚启用模型就被判定已完成」。
  app.post("/api/setup/begin", { preHandler: [app.authenticate] }, async () => setupService.begin());

  app.post("/api/setup/complete", { preHandler: [app.authenticate] }, async () => {
    const status = setupService.complete();
    sysLog.info(
      "system",
      "初始化引导已完成",
      { stage: "setup" },
      {
        models: status.counts.modelsEnabled,
        personas: status.counts.personas,
        securityIssues: status.security.issues.length,
      },
    );
    return status;
  });

  app.post("/api/setup/restart", { preHandler: [app.authenticate] }, async () => {
    const status = setupService.restart();
    sysLog.info("system", "初始化引导被重新打开", { stage: "setup" }, { operator: "admin" });
    return status;
  });
}
