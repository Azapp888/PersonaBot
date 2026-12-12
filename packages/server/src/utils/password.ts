import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/**
 * 管理员密码哈希工具。
 * 存储格式：`scrypt$<saltHex>$<hashHex>`。
 * 支持「明文密码」与「scrypt 哈希」两种形式校验，便于平滑迁移。
 */

const SCRYPT_KEYLEN = 64;

export function hashPassword(password: string, saltHex?: string): string {
  const salt = saltHex ? Buffer.from(saltHex, "hex") : randomBytes(16);
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

/** 合法的 scrypt 存储格式：scrypt$<saltHex>$<hashHex>。 */
const HASH_PATTERN = /^scrypt\$[0-9a-f]+\$[0-9a-f]+$/;

/**
 * 是否为**格式合法**的 scrypt 哈希。
 *
 * 旧实现只判断 `startsWith("scrypt$")`，于是「前缀对但内容坏」的哈希会走进哈希分支并
 * 因 salt/hash 缺失而返回 false（恰好 fail-closed）；而「前缀不对但非空」的值会掉到明文
 * 分支去和 plainFallback（默认 changeme）比较，等于把错误配置降级成默认口令。
 */
export function isHashed(stored: string): boolean {
  return HASH_PATTERN.test(stored);
}

/** 常量时间比较，避免时序侧信道。 */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * 校验输入密码是否匹配存储值。
 *
 * 三种情况：
 * - 空值：视为未配置，返回 false；
 * - 格式合法的 scrypt 哈希：按哈希校验；
 * - 其余非空值：**一律 false**，不再回退明文比较。
 *
 * 最后一条是关键：`ADMIN_PASSWORD_HASH` 填错（误粘 bcrypt 串、漏前缀、带换行）时，
 * 旧实现会拿 plainFallback（默认 changeme）做明文比较，等于把「配置写错」降级成
 * 「管理员口令是 changeme」，而启动自检又因为 passwordHash 非空而不再告警。
 */
export function verifyPassword(input: string, stored: string, plainFallback?: string): boolean {
  if (!stored) return false;
  if (isHashed(stored)) {
    const [, saltHex, hashHex] = stored.split("$");
    if (!saltHex || !hashHex) return false;
    const derived = scryptSync(input, Buffer.from(saltHex, "hex"), SCRYPT_KEYLEN).toString("hex");
    return safeEqual(derived, hashHex);
  }
  // 看起来像哈希（含 $）但不是合法 scrypt 格式：配置错误，失败关闭。
  if (stored.includes("$")) return false;
  return safeEqual(input, plainFallback ?? stored);
}
