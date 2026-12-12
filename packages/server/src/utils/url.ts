import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { fetchWithTimeout } from "./http";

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

/** IPv4 是否落在私网 / 环回 / 链路本地等保留段。 */
export function isPrivateIPv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64/10
    (a === 169 && b === 254) || // 链路本地（含云元数据 169.254.169.254）
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * IPv6 是否落在环回 / 未指定 / 链路本地 / ULA，或 IPv4 嵌入段（mapped / compatible）。
 *
 * IPv4 嵌入有**三种**写法，必须都认：
 * - 点分十进制 mapped：`::ffff:127.0.0.1`
 * - 十六进制压缩 mapped：`::ffff:7f00:1`（`new URL().hostname` 的实际输出）
 * - IPv4-compatible：`::7f00:1`（= `[::127.0.0.1]` 归一化结果）、`::a9fe:a9fe`（云元数据）
 *
 * 后两种都只匹配前 96 位为零的形式，把末 32 位当 IPv4 判定即可：
 * 私网就拦，公网（如 `::808:808` = 8.8.8.8）照常放行。
 */
export function isPrivateIPv6(host: string): boolean {
  const h = host.toLowerCase();
  const mapped = h.match(/^::ffff:(.+)$/);
  if (mapped) {
    const tail = mapped[1];
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(tail)) return isPrivateIPv4(tail);
    const hex = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) return isPrivateIPv4(hexToIpv4(hex[1], hex[2]));
  }
  // IPv4-compatible（RFC 4291 已废弃但仍可解析）：`::7f00:1` / `::a9fe:a9fe`
  const compat = h.match(/^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (compat) return isPrivateIPv4(hexToIpv4(compat[1], compat[2]));
  return h === "::" || h === "::1" || h.startsWith("fe80") || h.startsWith("fc") || h.startsWith("fd");
}

/** 两个 16 位十六进制组 → 点分十进制 IPv4。 */
function hexToIpv4(hiHex: string, loHex: string): string {
  const hi = parseInt(hiHex, 16);
  const lo = parseInt(loHex, 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

/** 主机名是否指向私网 / 环回 / 链路本地（含云元数据地址）。 */
export function isPrivateHostname(hostname: string): boolean {
  const host = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  const ipVersion = isIP(host);
  if (ipVersion === 4) return isPrivateIPv4(host);
  if (ipVersion === 6) return isPrivateIPv6(host);
  return false;
}

/**
 * 出站目标必须指向公网：解析 DNS 后对**每个**地址做私网判定，返回规范化后的 URL。
 *
 * 与 `assertHttpUrl(..., {allowPrivate:false})` 的区别：那个只看字面量（同步、不解析 DNS），
 * 攻击者用自己域名（A 记录指 192.168.x / 169.254.169.254）即可绕过。凡是「把凭据或内容
 * 发到用户可控地址」的场景都必须用这个异步版本。
 *
 * 这是全仓唯一实现：attachments（下载附件）与 dingtalk（回信 webhook）共用，避免下次只有一处被修。
 */
export async function assertPublicHttpUrl(raw: string, label = "地址"): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(String(raw ?? "").trim());
  } catch {
    throw new Error(`${label}不是合法的 URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label}只支持 http / https`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label}不允许包含用户名或密码`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new Error(`${label}缺少主机名`);
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error(`${label}不允许指向内网地址`);
  }
  const literal = isIP(host);
  if (literal === 4) {
    if (isPrivateIPv4(host)) throw new Error(`${label}不允许指向内网地址`);
    return parsed.toString();
  }
  if (literal === 6) {
    if (isPrivateIPv6(host)) throw new Error(`${label}不允许指向内网地址`);
    return parsed.toString();
  }
  let resolved: { address: string }[];
  try {
    resolved = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error(`${label}无法解析`);
  }
  for (const { address } of resolved) {
    if (
      (isIP(address) === 4 && isPrivateIPv4(address)) ||
      (isIP(address) === 6 && isPrivateIPv6(address))
    ) {
      throw new Error(`${label}不允许指向内网地址`);
    }
  }
  return parsed.toString();
}

/**
 * 出站请求的「逐跳公网校验」版本：3xx 不自动跟随，而是手动取 Location 再复检一次。
 *
 * 只校验首跳是不够的：`fetchWithTimeout` 默认 `redirect: "follow"`，一个公网地址
 * 302 到 `http://169.254.169.254/` 就会让服务端替攻击者打内网（附件下载与钉钉回信
 * 都踩过这个坑）。这里把跳转逻辑收成一份实现，供 attachments 与 dingtalk 共用。
 */
export const MAX_PUBLIC_REDIRECTS = 2;

export interface FetchPublicInit {
  timeoutMs: number;
  headers?: Record<string, string>;
  method?: string;
  body?: string;
  /** 错误文案前缀，用于区分是哪个调用方被拦。 */
  label?: string;
}

export async function fetchPublic(url: string, init: FetchPublicInit): Promise<Response> {
  const { label = "地址", ...rest } = init;
  let target = url;
  for (let hop = 0; hop <= MAX_PUBLIC_REDIRECTS; hop++) {
    target = await assertPublicHttpUrl(target, label);
    const res = await fetchWithTimeout(target, { ...rest, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new Error(`${label}重定向缺少 Location`);
      try {
        target = new URL(location, target).toString();
      } catch {
        throw new Error(`${label}重定向地址非法`);
      }
      continue;
    }
    return res;
  }
  throw new Error(`${label}重定向次数过多`);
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

/**
 * 两个 apiBase 是否「同一个上游端点」：scheme + host + port + path 全部一致。
 *
 * 复用已保存的 API Key 时必须用这个而不是 `sameHost`：同一主机的不同 path 可能是不同服务，
 * 而 normalizeBase 那种「去掉协议再比」的做法还会让 https 存的 Key 被 http 地址取走。
 */
export function sameBase(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    const port = (u: URL) => u.port || (u.protocol === "https:" ? "443" : "80");
    const path = (u: URL) => u.pathname.replace(/\/+$/, "");
    return (
      ua.protocol === ub.protocol &&
      ua.hostname.toLowerCase() === ub.hostname.toLowerCase() &&
      port(ua) === port(ub) &&
      path(ua) === path(ub)
    );
  } catch {
    return false;
  }
}
