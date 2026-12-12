import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { config } from "../config";
import type { AdminClaims } from "../auth/plugin";
import { RateLimiter } from "../utils/rateLimit";
import { verifyPassword } from "../utils/password";
import { revokeToken } from "../utils/token-revocation";
import { sysLog } from "../logging";

// 登录限流（A-03）：**只统计失败**。
// 旧实现把 hit() 放在口令校验之前，于是「尝试次数」= 「失败次数 + 成功次数」，
// 10 次错误口令就能把管理员锁死 15 分钟，且锁定期间正确口令也一律 429（无解锁接口）。
// 现在：先校验，失败才计数；账号维度窗口收紧到 60s，避免长时间锁死。
const LOGIN_WINDOW_MS = numOr(process.env.LOGIN_RATE_WINDOW_MS, 15 * 60 * 1000);
const LOGIN_MAX_FAILURES = numOr(process.env.LOGIN_RATE_MAX, 10);
const ACCOUNT_LOCK_MS = numOr(process.env.LOGIN_LOCKOUT_MS, 60 * 1000);
const ACCOUNT_MAX_FAILURES = numOr(process.env.LOGIN_RATE_MAX, 10);
const loginLimiter = new RateLimiter({ windowMs: LOGIN_WINDOW_MS, max: LOGIN_MAX_FAILURES });
const accountLimiter = new RateLimiter({ windowMs: ACCOUNT_LOCK_MS, max: ACCOUNT_MAX_FAILURES });

function numOr(raw: string | undefined, fallback: number): number {
  const n = Number(raw ?? "");
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 把 JWT_TTL 解析成秒（`7d` / `12h` / `30m` / `45s` / `900`）；解析不出时退回 7 天。 */
export function tokenTtlSeconds(ttl: string): number {
  const m = /^(\d+)\s*([smhd]?)$/i.exec(ttl.trim());
  if (!m) return 7 * 24 * 60 * 60;
  const value = Number(m[1]);
  const unit = (m[2] || "s").toLowerCase();
  const factor = unit === "d" ? 86400 : unit === "h" ? 3600 : unit === "m" ? 60 : 1;
  const seconds = value * factor;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 7 * 24 * 60 * 60;
}

/** 按本次请求的实际协议决定 cookie 是否带 Secure（COOKIE_SECURE=auto 时）。 */
function cookieSecureFor(request: { protocol?: string }): boolean {
  const mode = config.admin.cookieSecure;
  if (mode === true || mode === false) return mode;
  // request.protocol 受 TRUST_PROXY 约束；不直接读裸 x-forwarded-proto（未设代理时可伪造降级）。
  return request.protocol === "https";
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/auth/login", async (request, reply) => {
    const ip = request.ip || "unknown";
    const body = request.body as { username?: string; password?: string } | undefined;
    const username = body?.username?.trim() ?? "";
    const password = body?.password ?? "";

    // 锁定期间直接拒绝（这里查的是「已累计的失败次数」，不是本次尝试）
    if (!loginLimiter.allowed(ip)) {
      const retryAfter = Math.ceil(loginLimiter.retryAfterMs(ip) / 1000);
      reply.header("Retry-After", String(retryAfter));
      return reply.code(429).send({ error: "too_many_requests", message: "登录尝试过于频繁，请稍后再试" });
    }
    if (username && !accountLimiter.allowed(username)) {
      const retryAfter = Math.ceil(accountLimiter.retryAfterMs(username) / 1000);
      reply.header("Retry-After", String(retryAfter));
      sysLog.warn("system", "同一账号登录尝试过于频繁", { stage: "auth" }, { username, ip });
      return reply.code(429).send({ error: "too_many_requests", message: "该账号登录尝试过于频繁，请稍后再试" });
    }

    const storedSecret = config.admin.passwordHash || config.admin.password;
    const userOk = username === config.admin.username;
    const passOk = verifyPassword(password, storedSecret, config.admin.password);
    if (!userOk || !passOk) {
      // 只有失败才计数：成功登录不再消耗配额，也不会把管理员锁死。
      loginLimiter.hit(ip);
      if (username) accountLimiter.hit(username);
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
    // A-11：cookie 有效期与 JWT_TTL 对齐，不再硬编码 7 天
    const maxAge = tokenTtlSeconds(config.admin.tokenTtl);
    // A-10：Secure 按请求协议动态判定（见 cookieSecureFor 注释）
    const secure = cookieSecureFor(request);
    reply.setCookie("pb_token", token, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure,
      maxAge,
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
    // A-11：清除时属性必须与写入一致，否则部分浏览器不会真正删除
    reply.clearCookie("pb_token", {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: cookieSecureFor(request),
    });
    return { ok: true };
  });

  app.get("/api/auth/me", { preHandler: [app.authenticate] }, async (request) => {
    return { username: request.admin?.username ?? config.admin.username };
  });
}
