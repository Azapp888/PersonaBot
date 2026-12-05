/**
 * JWT 吊销名单（进程内）。
 *
 * 之前 `/api/auth/logout` 只是清 cookie，签出去的 token 在 TTL 内依然有效——
 * 换设备、怀疑终端被控时没有任何「立刻让旧 token 失效」的手段。
 *
 * 这里用最轻的方案：签发时带 `jti`，登出时把 jti 记进来（连同过期时间），
 * 鉴权时查一次。多实例部署需要换成共享存储（Redis / DB 表），单进程部署足够。
 */
const revoked = new Map<string, number>();
/** 名单上限，避免被大量登出请求撑爆内存；超出时按过期时间清理最旧的。 */
const MAX_ENTRIES = 5000;

function prune(now = Date.now()): void {
  for (const [jti, exp] of revoked) {
    if (exp <= now) revoked.delete(jti);
  }
  if (revoked.size <= MAX_ENTRIES) return;
  const sorted = [...revoked.entries()].sort((a, b) => a[1] - b[1]);
  for (const [jti] of sorted.slice(0, revoked.size - MAX_ENTRIES)) revoked.delete(jti);
}

/** 吊销一个 token。exp 为 JWT 的 `exp`（秒级），缺省按 7 天计。 */
export function revokeToken(jti: string | undefined, expSeconds?: number): void {
  if (!jti) return;
  const expMs = expSeconds && Number.isFinite(expSeconds) ? expSeconds * 1000 : Date.now() + 7 * 24 * 3600 * 1000;
  revoked.set(jti, expMs);
  prune();
}

/** 该 jti 是否已被吊销（过期的条目会被顺手清掉）。 */
export function isTokenRevoked(jti: string | undefined): boolean {
  if (!jti) return false;
  const exp = revoked.get(jti);
  if (!exp) return false;
  if (exp <= Date.now()) {
    revoked.delete(jti);
    return false;
  }
  return true;
}

/** 供测试与运维观察。 */
export function revokedCount(): number {
  prune();
  return revoked.size;
}

export function clearRevoked(): void {
  revoked.clear();
}
