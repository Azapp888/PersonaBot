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
  app.addHook("onSend", async (request, reply, payload) => {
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
    // HSTS 只在**实际是 https**（或强制 cookieSecure=true）时下发。
    // 原来只判 isProd：明文 http 部署也会收到 HSTS，浏览器按 RFC 6797 直接忽略，
    // 但语义上是错的（且会误导排障）。开关与 COOKIE_SECURE 保持一致。
    const httpsRequest = request.protocol === "https";
    const hstsEnabled = config.admin.cookieSecure === true || (config.admin.cookieSecure === "auto" && httpsRequest);
    if (hstsEnabled) {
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
    // 用 wildcard: true（@fastify/static 默认值）而不是 false。
    //
    // wildcard:false 只在**注册那一刻**为已存在的文件建路由，之后 pnpm build 生成的新 hash
    // 产物（如 index-XXXX.js）没有路由 → 落到 notFound 兜底 → 返回 index.html。
    // 浏览器拿 HTML 当 JS 解析 → "Unexpected token '<'" → 整页白屏，且不重启进程永远好不了。
    // wildcard:true 由插件按请求读磁盘（内部 send 会做 root 逃逸检查），运行期新增文件立即可取。
    await app.register(fastifyStatic, { root: adminDist, wildcard: true });
    app.setNotFoundHandler((request, reply) => {
      const url = request.raw.url ?? "/";
      if (url.startsWith("/api")) {
        return reply.code(404).send({ error: "not_found" });
      }
      // 静态资源找不到时必须给 404，不能伪装成 200 + index.html。
      // 否则浏览器把 HTML 当脚本/样式解析，报错信息与真实原因（文件不存在）完全对不上。
      if (isStaticAssetRequest(url, request.headers.accept)) {
        return reply.code(404).send({ error: "not_found" });
      }
      // 其余路径是前端路由（SPA 深链刷新），回 index.html 让前端自己渲染。
      return (reply as any).sendFile("index.html");
    });
    logger.info({ adminDist }, "serving admin frontend");
  } else {
    logger.warn("admin dist not found, only API will be served (use vite dev for frontend)");
  }

  return app;
}

/** 常见静态资源扩展名（命中即视为「资源请求」，缺失时必须是 404）。 */
const STATIC_EXTENSIONS = new Set([
  ".js", ".mjs", ".css", ".map", ".png", ".jpg", ".jpeg", ".svg", ".ico",
  ".gif", ".webp", ".woff", ".woff2", ".ttf", ".eot",
]);

/**
 * 判断一个请求是否「在要静态资源」。
 *
 * 规则：
 * - `/assets/` 前缀：一律算资源（Vite 产物都在这里，含 `.json`）；
 * - 其余路径按扩展名判断（`.js/.css/.png/...`）。
 *
 * 仅用于 notFound 兜底里决定「404 还是 index.html」，不参与文件解析，
 * 因此即使判断错了也不会造成越权读取——真正的读写仍由 @fastify/static 在 dist 根内完成。
 */
export function isStaticAssetRequest(url: string, accept?: string): boolean {
  const pathname = url.split("?")[0].split("#")[0];
  if (pathname.startsWith("/assets/")) return true;
  // 点开头的路径段（`.env`、`.git/config` 之类）一律不当 SPA 路由。
  // 这同时兜住了 /assets/../../.env 被 HTTP 层归一化成 /.env 的情况：
  // 不泄露内容，也不再回 index.html 200（否则扫描器会误以为文件存在）。
  if (pathname.split("/").some((seg) => seg.startsWith(".") && seg !== "." && seg !== "..")) return true;
  // 明确只要数据/脚本、不接受 HTML 的请求，不该拿到 index.html。
  // 放在扩展名判断之前：像 /rpc（无扩展名）也可能是要 JSON 的调用。
  if (accept && !accept.includes("text/html") && !accept.includes("*/*")) return true;
  const dot = pathname.lastIndexOf(".");
  if (dot === -1) return false;
  const ext = pathname.slice(dot).toLowerCase();
  if (STATIC_EXTENSIONS.has(ext)) return true;
  // .json 只在 /assets 下算资源；顶层 /manifest.json 之类仍交给 SPA 兜底（上面已处理 /assets/）
  return false;
}
