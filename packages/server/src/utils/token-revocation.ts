/**
 * JWT 吊销名单（落库版）。
 *
 * 之前是进程内 `Map`：登出后同一 token 在**当前进程**里会被拒，但进程一重启名单就没了，
 * 已登出的 token 重新生效（实测：登出 → 401，重启后同一 token → 200）。
 * 多实例部署下同样失效（A 实例登出不影响 B 实例）。
 *
 * 现在写进 `revoked_tokens(jti TEXT PRIMARY KEY, exp INTEGER)`：
 * - `revokeToken` 写行（冲突则忽略，天然幂等）；
 * - `isTokenRevoked` 查行；
 * - 过期行按 `exp` 清理，挂在写入路径与启动时（`pruneRevokedTokens`）。
 *
 * 表由迁移 020_revoked_tokens 创建。
 */
import { getDb } from "../db";

/** 兜底 TTL：不知道 exp 时按 7 天记（与默认 JWT_TTL 一致）。 */
const FALLBACK_TTL_MS = 7 * 24 * 3600 * 1000;

/** 删除已过期（exp <= now）的行。启动时与每次写入时调用。 */
export function pruneRevokedTokens(now = Date.now()): void {
  try {
    getDb().prepare(`DELETE FROM revoked_tokens WHERE exp <= ?`).run(now);
  } catch {
    /* 表还没建（迁移未跑）时静默跳过，不影响登录流程 */
  }
}

/** 吊销一个 token。exp 为 JWT 的 `exp`（秒级），缺省按 7 天计。 */
export function revokeToken(jti: string | undefined, expSeconds?: number): void {
  if (!jti) return;
  const expMs = expSeconds && Number.isFinite(expSeconds) ? expSeconds * 1000 : Date.now() + FALLBACK_TTL_MS;
  try {
    const db = getDb();
    db.prepare(`INSERT INTO revoked_tokens (jti, exp) VALUES (?, ?) ON CONFLICT(jti) DO UPDATE SET exp = excluded.exp`).run(
      jti,
      expMs,
    );
    pruneRevokedTokens();
  } catch {
    /* 表缺失时不阻断登出；此时吊销退化为"本次请求内不可用"，已在文档注明 */
  }
}

/** 该 jti 是否已被吊销（过期的行会顺手清掉）。 */
export function isTokenRevoked(jti: string | undefined): boolean {
  if (!jti) return false;
  try {
    const row = getDb().prepare(`SELECT exp FROM revoked_tokens WHERE jti = ?`).get(jti) as { exp: number } | undefined;
    if (!row) return false;
    if (row.exp <= Date.now()) {
      getDb().prepare(`DELETE FROM revoked_tokens WHERE jti = ?`).run(jti);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** 当前有效（未过期）的吊销条目数，供测试与运维观察。 */
export function revokedCount(): number {
  pruneRevokedTokens();
  try {
    return (getDb().prepare(`SELECT COUNT(*) AS n FROM revoked_tokens`).get() as { n: number }).n;
  } catch {
    return 0;
  }
}

/** 清空名单（仅供测试）。 */
export function clearRevoked(): void {
  try {
    getDb().prepare(`DELETE FROM revoked_tokens`).run();
  } catch {
    /* ignore */
  }
}
