import Fastify, { type FastifyInstance } from "fastify";
import fastifyCors from "@fastify/cors";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "./config";
import { logger } from "./logger";
import { registerAuth } from "./auth/plugin";
import { registerApiKeyAuth } from "./auth/api-key";
import { authRoutes } from "./routes/auth";
import { setupRoutes } from "./routes/setup";
import { botRoutes } from "./routes/bots";
import { platformRoutes } from "./routes/platforms";
import { personaRoutes } from "./routes/personas";
import { modelRoutes } from "./routes/models";
import { searchRoutes } from "./routes/search";
import { memoryRoutes } from "./routes/memories";
import { statsRoutes } from "./routes/stats";
import { settingsRoutes } from "./routes/settings";
import { skillRoutes } from "./routes/skills";
import { systemRoutes } from "./routes/system";
import { logRoutes } from "./routes/logs";
import { conversationRoutes } from "./routes/conversations";
import { openApiRoutes } from "./routes/open-api";
import { openApiAdminRoutes } from "./routes/open-api-admin";

function findAdminDist(): string | null {
  const candidates = [
    process.env.ADMIN_DIST,
    // 从仓库根启动（docker / 手动 node packages/server/dist/index.js）
    resolve(process.cwd(), "packages", "admin", "dist"),
    // 从 packages/server 启动（pnpm --filter start）：dist/app.js 与 src/app.ts 两种层级
    resolve(__dirname, "..", "..", "admin", "dist"),
    resolve(__dirname, "..", "..", "..", "packages", "admin", "dist"),
    // 生产镜像：构建产物被复制到 server 的 public 目录
    resolve(__dirname, "..", "public"),
    resolve(__dirname, "public"),
  ].filter(Boolean) as string[];
  for (const dir of candidates) {
    if (dir && existsSync(resolve(dir, "index.html"))) return dir;
  }
  return null;
}

export async function buildApp(): Promise<FastifyInstance> {
  const app: FastifyInstance = Fastify({
    loggerInstance: logger,
    // 仅在显式配置 TRUST_PROXY=1 时信任反向代理头，避免伪造 X-Forwarded-For 绕过登录限流。
    trustProxy: config.trustProxy,
    bodyLimit: 10 * 1024 * 1024,
  } as any) as unknown as FastifyInstance;

  // 默认不开启 CORS：生产环境管理后台与 API 同源，无需跨域。
  // 仅当显式配置 CORS_ORIGINS 时才允许列出的来源携带凭据访问，避免任意来源反射凭据。
  if (config.corsOrigins.length > 0) {
    await app.register(fastifyCors, {
      origin: config.corsOrigins,
      credentials: true,
    });
    logger.info({ origins: config.corsOrigins }, "CORS enabled for configured origins");
  }

  // 基础安全响应头（等价于 helmet 的最小集合，避免引入额外依赖）
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("X-XSS-Protection", "0");
    // CSP：管理后台是自托管 SPA（脚本/样式均来自同源构建产物），
    // 因此可以收紧到 self；内联样式属性仍需 style-src 的 unsafe-inline，图片允许 data: 与外链头像。
    reply.header(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https:",
        "font-src 'self' data:",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; "),
    );
    if (config.isProd) {
      reply.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    return payload;
  });

  // 统一错误处理：不向客户端泄露堆栈 / 内部细节
  app.setErrorHandler((error, request, reply) => {
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    if (status >= 500) {
      logger.error({ err: error.message, url: request.url }, "request failed");
      return reply.code(status).send({ error: "internal_error", message: "服务器内部错误" });
    }
    // 4xx 也不回显原始 message：它可能带绝对路径、上游返回片段或 SQL 细节
    logger.warn({ err: error.message, url: request.url, status }, "request rejected");
    const message =
      status === 400
        ? "请求参数有误"
        : status === 401
          ? "未登录或会话已过期"
          : status === 403
            ? "没有权限执行该操作"
            : status === 404
              ? "资源不存在"
              : status === 413
                ? "请求内容过大"
                : status === 429
                  ? "请求过于频繁，请稍后再试"
                  : "请求未能完成";
    return reply.code(status).send({ error: "request_error", message });
  });

  await registerAuth(app);
  await registerApiKeyAuth(app);

  await app.register(authRoutes);
  await app.register(setupRoutes);
  await app.register(openApiRoutes);
  await app.register(openApiAdminRoutes);
  await app.register(platformRoutes);
  await app.register(botRoutes);
  await app.register(personaRoutes);
  await app.register(modelRoutes);
  await app.register(searchRoutes);
  await app.register(memoryRoutes);
  await app.register(statsRoutes);
  await app.register(logRoutes);
  await app.register(conversationRoutes);
  await app.register(settingsRoutes);
  await app.register(skillRoutes);
  await app.register(systemRoutes);

  const adminDist = findAdminDist();
  if (adminDist) {
    const fastifyStatic = require("@fastify/static");
    await app.register(fastifyStatic, { root: adminDist, wildcard: false });
    app.setNotFoundHandler((request, reply) => {
      if (request.raw.url && request.raw.url.startsWith("/api")) {
        return reply.code(404).send({ error: "not_found" });
      }
      return (reply as any).sendFile("index.html");
    });
    logger.info({ adminDist }, "serving admin frontend");
  } else {
    logger.warn("admin dist not found, only API will be served (use vite dev for frontend)");
  }

  return app;
}
