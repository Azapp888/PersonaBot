import type { FastifyRequest } from "fastify";
import { sysLog } from "../logging";

/**
 * 管理员敏感操作审计。
 *
 * 复用 `system_logs`（category = `audit`）而不新增表：日志页已经支持按类别筛选与 JSON/Markdown 导出，
 * 审计记录天然可查、可导出、可轮转。记录内容固定包含「谁、什么时候、从哪个 IP、对什么做了什么」。
 */
export interface AuditEvent {
  action: string;
  target?: string | null;
  detail?: unknown;
  actor?: string | null;
  ip?: string | null;
}

export function auditLog(event: AuditEvent): void {
  sysLog.info(
    "audit",
    `审计：${event.action}`,
    { stage: "audit" },
    {
      action: event.action,
      target: event.target ?? null,
      actor: event.actor ?? null,
      ip: event.ip ?? null,
      at: new Date().toISOString(),
      detail: event.detail ?? null,
    },
  );
}

/** 从请求里自动带出操作者与来源 IP。 */
export function auditFromRequest(
  request: FastifyRequest,
  action: string,
  target?: string | null,
  detail?: unknown,
): void {
  auditLog({
    action,
    target: target ?? null,
    detail,
    actor: request.admin?.username ?? null,
    ip: request.ip ?? null,
  });
}
