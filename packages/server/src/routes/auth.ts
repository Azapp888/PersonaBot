import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { config } from "../config";
import type { AdminClaims } from "../auth/plugin";
import { RateLimiter } from "../utils/rateLimit";
import { verifyPassword } from "../utils/password";
import { revokeToken } from "../utils/token-revocation";
import { sysLog } from "../logging";

// 登录限流：同一 IP 15 分钟内最多 10 次尝试，抵御暴力破解。
const loginLimiter = new RateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
// 账号维度限流：同一用户名 15 分钟内最多 10 次尝试（换 IP 也绕不过，防止针对固定账号的慢速爆破）。
const accountLimiter = new RateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/auth/login", async (request, reply) => {
    const ip = request.ip || "unknown";
    const body = request.body as { username?: string; password?: string } | undefined;
    const username = body?.username?.trim() ?? "";
    const password = body?.password ?? "";

    if (!loginLimiter.hit(ip)) {
      const retryAfter = Math.ceil(loginLimiter.retryAfterMs(ip) / 1000);
      reply.header("Retry-After", String(retryAfter));
      return reply.code(429).send({ error: "too_many_requests", message: "登录尝试过于频繁，请稍后再试" });
    }
    if (username && !accountLimiter.hit(username)) {
      const retryAfter = Math.ceil(accountLimiter.retryAfterMs(username) / 1000);
      reply.header("Retry-After", String(retryAfter));
      sysLog.warn("system", "同一账号登录尝试过于频繁", { stage: "auth" }, { username, ip });
      return reply.code(429).send({ error: "too_many_requests", message: "该账号登录尝试过于频繁，请稍后再试" });
    }

    const storedSecret = config.admin.passwordHash || config.admin.password;
    const userOk = username === config.admin.username;
    const passOk = verifyPassword(password, storedSecret, config.admin.password);
    if (!userOk || !passOk) {
      sysLog.warn("system", "管理员登录失败", { stage: "auth" }, { username, ip });
      return reply.code(401).send({ error: "invalid_credentials", message: "用户名或密码错误" });
    }
    // 登录成功，清除该 IP / 账号的失败计数
    loginLimiter.reset(ip);
    if (username) accountLimiter.reset(username);

    // 带 jti 签发：登出时可立刻吊销，而不是等 7 天后自然过期
    const jti = randomUUID();
    const claims: AdminClaims = { sub: username, username, jti };
    const token = app.jwt.sign(claims, { expiresIn: config.admin.tokenTtl });
    reply.setCookie("pb_token", token, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: config.isProd,
      maxAge: 7 * 24 * 60 * 60,
    });
    sysLog.info("system", "管理员登录成功", { stage: "auth" }, { username, ip });
    // 只返回用户名：JWT 走 httpOnly cookie，是唯一通道。
    // 曾经同时 `return { token, username }`，等于把同一个 7 天有效期的凭据交回 JS 上下文，
    // httpOnly 的意义被抵消（XSS 或响应日志都能拿到token）。
    return { username };
  });

  app.post("/api/auth/logout", async (request, reply) => {
    // 尽力吊销：token 有效则拉黑 jti；已过期/未登录也照常返回 ok，避免前端登出卡住
    try {
      const payload = await request.jwtVerify<AdminClaims>();
      revokeToken(payload.jti, payload.exp);
      sysLog.info("system", "管理员登出", { stage: "auth" }, { username: payload.username ?? null });
    } catch {
      /* 无需吊销 */
    }
    reply.clearCookie("pb_token", { path: "/" });
    return { ok: true };
  });

  app.get("/api/auth/me", { preHandler: [app.authenticate] }, async (request) => {
    return { username: request.admin?.username ?? config.admin.username };
  });
}
