import { isIP } from "node:net";

export interface HttpUrlOptions {
  /**
   * 是否允许私网 / 环回 / 链路本地地址。默认允许（自托管模型、内网网关是合理用法）；
   * 会把「已保存的凭据」带给该地址的场景应显式传 `allowPrivate: false`。
   */
  allowPrivate?: boolean;
}

/**
 * 用户可控地址的协议与主机限制：只允许 http / https，拒绝 URL 内嵌用户名/密码。
 * 默认不解析 DNS，因此只能拦截字面量私网 IP 与 localhost/*.local/*.internal。
 */
export function assertHttpUrl(raw: string, label = "URL", options: HttpUrlOptions = {}): string {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error(`${label} 不能为空`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} 不是合法的 URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} 只支持 http / https`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} 不允许包含用户名或密码`);
  }
  if (options.allowPrivate === false && isPrivateHostname(parsed.hostname)) {
    throw new Error(`${label} 不允许指向私网 / 环回地址`);
  }
  return parsed.toString().replace(/\/$/, "");
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p))) return false;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true; // 链路本地 / 云元数据
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function isPrivateIpv6(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "::1" || h === "::") return true;
  if (h.startsWith("fc") || h.startsWith("fd")) return true; // ULA
  if (h.startsWith("fe80")) return true; // 链路本地
  if (h.startsWith("::ffff:")) return isPrivateIpv4(h.slice(7));
  return false;
}

/** 主机名是否指向私网 / 环回 / 链路本地（含云元数据地址）。 */
export function isPrivateHostname(hostname: string): boolean {
  const host = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  const ipVersion = isIP(host);
  if (ipVersion === 4) return isPrivateIpv4(host);
  if (ipVersion === 6) return isPrivateIpv6(host);
  return false;
}

/**
 * 判断两个地址是否「同一上游」：协议 + 主机 + 端口一致（路径可不同）。
 * 用于限制「已存密钥只能在原地址上复用」，避免把密钥带去新域名。
 */
export function sameHost(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    const port = (u: URL) => u.port || (u.protocol === "https:" ? "443" : "80");
    return ua.protocol === ub.protocol && ua.hostname.toLowerCase() === ub.hostname.toLowerCase() && port(ua) === port(ub);
  } catch {
    return false;
  }
}
