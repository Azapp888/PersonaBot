import {
  createHash,
  createHmac,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";
import { config } from "../config";
import { logger } from "../logger";

const KEY = createHash("sha256").update(config.encryptionKey).digest();

/**
 * 使用 AES-256-GCM 加密敏感字段（如 QQ ClientSecret、API Key）。
 * 输出格式: base64(iv).base64(tag).base64(cipher)
 */
export function encryptSecret(plain: string): string {
  if (!plain) return "";
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", KEY, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString("base64"), tag.toString("base64"), enc.toString("base64")].join(".");
}

/** 解密失败（密文损坏，或 ENCRYPTION_KEY 变更过）。 */
export class SecretDecryptError extends Error {
  constructor(message = "敏感字段解密失败：请确认 ENCRYPTION_KEY 未变更，并重新填写该密钥") {
    super(message);
    this.name = "SecretDecryptError";
  }
}

/**
 * 解密敏感字段。失败时**抛错**而不是把密文当明文返回。
 *
 * 历史行为是 `return payload`：ENCRYPTION_KEY 变更后，密文会被当成 API Key 直接发给上游，
 * 表面现象是「密钥莫名失效」，日志里毫无线索。现在改为显式失败。
 */
export function decryptSecret(payload: string): string {
  if (!payload) return "";
  const parts = payload.split(".");
  if (parts.length !== 3) return payload; // 兼容历史明文
  try {
    const iv = Buffer.from(parts[0], "base64");
    const tag = Buffer.from(parts[1], "base64");
    const data = Buffer.from(parts[2], "base64");
    const decipher = createDecipheriv("aes-256-gcm", KEY, iv);
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(data), decipher.final()]);
    return dec.toString("utf8");
  } catch (err) {
    logger.error({ err: (err as Error).message }, "secret decryption failed (ENCRYPTION_KEY changed?)");
    throw new SecretDecryptError();
  }
}

/**
 * 读配置场景用的宽松版：解密失败返回空字符串 + 记 error 日志。
 *
 * 「读设置」这类路径如果抛错会让整个服务不可用，因此这里退化为「视为未配置」：
 * 上游会收到明确的「缺少密钥」错误，而不是拿密文去请求。真正要拿密钥发请求的地方仍应优先用 `decryptSecret`。
 */
export function tryDecryptSecret(payload: string, context?: Record<string, unknown>): string {
  if (!payload) return "";
  try {
    return decryptSecret(payload);
  } catch {
    logger.error({ ...context }, "secret unreadable, treated as unset");
    return "";
  }
}

export function generateToken(prefix = ""): string {
  return prefix + randomBytes(16).toString("hex");
}

export function hmac(value: string): string {
  return createHmac("sha256", config.admin.jwtSecret).update(value).digest("hex");
}

/** 开放 API 密钥的散列存储形式（密钥本身是高熵随机串，直接 sha256 即可）。 */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
