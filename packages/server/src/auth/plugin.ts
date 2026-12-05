import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fastifyJwt from "@fastify/jwt";
import fastifyCookie from "@fastify/cookie";
import { config } from "../config";
import { isTokenRevoked } from "../utils/token-revocation";

export interface AdminClaims {
  sub: string;
  username: string;
  /** JWT ID：登出时据此把 token 加入吊销名单。 */
  jti?: string;
  /** 过期时间（秒级），来自 JWT 标准声明。 */
  exp?: number;
}

declare module "fastify" {
  interface FastifyInstance {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
  interface FastifyRequest {
    admin?: AdminClaims;
  }
}

export async function registerAuth(app: FastifyInstance): Promise<void> {
  await app.register(fastifyCookie);
  await app.register(fastifyJwt, {
    secret: config.admin.jwtSecret,
    // 同时支持 Authorization: Bearer 与 httpOnly cookie（pb_token）
    cookie: { cookieName: "pb_token", signed: false },
  });

  app.decorate("authenticate", async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const payload = await request.jwtVerify<AdminClaims>();
      // 登出后 token 立即失效（进程内名单，见 utils/token-revocation.ts）
      if (isTokenRevoked(payload.jti)) {
        return reply.code(401).send({ error: "unauthorized", message: "会话已失效，请重新登录" });
      }
      request.admin = payload;
    } catch {
      return reply.code(401).send({ error: "unauthorized", message: "未登录或会话已过期" });
    }
  });
}
