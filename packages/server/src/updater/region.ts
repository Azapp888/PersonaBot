import { connect } from "node:net";
import { fetchWithTimeout } from "../utils/http";
import { logger } from "../logger";

/**
 * 部署地域检测。
 *
 * 目的：判断这台机器在中国大陆境内时，更新优先走国内镜像（AtomGit），
 * 否则走 GitHub。检测必须是「尽力而为、永不阻塞」的：
 *
 * 1. 查公网 IP 的国家（多个免费来源，各自带超时）；
 * 2. 全部失败时退化为 TCP 探测：国内时 GitHub 常常连不上/超时，而 AtomGit 可达，
 *    这时按「国内」处理（宁可走国内镜像，也不要卡在拉不动的远端）；
 * 3. 仍无法判断时默认国内（本产品的用户与部署大多在国内，误判成本更低）。
 *
 * 结果缓存在内存里（地域不会分钟级变化），可通过 force 重新检测。
 */
export type RegionSource = "ip" | "probe" | "default" | "override";

export interface RegionInfo {
  /** 是否按「中国大陆」处理。 */
  isChina: boolean;
  /** ISO 3166-1 alpha-2 国家码，未知为 null。 */
  country: string | null;
  /** 公网 IP（仅用于展示与排查，检测不到为 null）。 */
  ip: string | null;
  /** 判定来源：ip=IP 归属，probe=连通性探测，default=兜底，override=环境变量强制。 */
  source: RegionSource;
  /** 面向用户的简短说明。 */
  message: string;
  checkedAt: number;
}

/** 明确属于中国大陆的国家码（CN 为主，HK/MO/TW 按「可访问 GitHub」处理）。 */
const CHINA_CODES = new Set(["CN"]);

interface IpApiResult {
  ip: string | null;
  country: string | null;
}

/** 依次尝试多个免费 IP 归属接口，任一成功即返回。 */
async function lookupIpRegion(timeoutMs: number): Promise<IpApiResult | null> {
  const sources: { url: string; parse: (d: any) => IpApiResult }[] = [
    { url: "https://ipapi.co/json/", parse: (d) => ({ ip: d?.ip ?? null, country: d?.country_code ?? null }) },
    { url: "https://ipinfo.io/json", parse: (d) => ({ ip: d?.ip ?? null, country: d?.country ?? null }) },
    { url: "https://api.ip.sb/geoip", parse: (d) => ({ ip: d?.ip ?? null, country: d?.country_code ?? null }) },
    { url: "https://ip.useragentinfo.com/json", parse: (d) => ({ ip: d?.ip ?? null, country: d?.country_code ?? d?.countryCode ?? null }) },
  ];
  for (const source of sources) {
    try {
      const res = await fetchWithTimeout(source.url, {
        headers: { "User-Agent": "PersonaBot", Accept: "application/json" },
        timeoutMs,
      });
      if (!res.ok) continue;
      const data = await res.json();
      const parsed = source.parse(data);
      if (parsed.country) return parsed;
    } catch {
      // 下一个来源
    }
  }
  return null;
}

/** TCP 探测某个 host:port 是否可达（毫秒级超时，不解析、不发送数据）。 */
export function probeTcp(host: string, port = 443, timeoutMs = 4000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

/**
 * 连通性探测：GitHub 不可达而 AtomGit 可达 → 视为国内网络。
 * 两边都可达或都不可达时不作判断（返回 null）。
 */
export async function probeRegionByConnectivity(timeoutMs = 4000): Promise<boolean | null> {
  const [github, atomgit] = await Promise.all([
    probeTcp("github.com", 443, timeoutMs),
    probeTcp("atomgit.com", 443, timeoutMs),
  ]);
  if (!github && atomgit) return true;
  if (github && !atomgit) return false;
  return null;
}

let cache: RegionInfo | null = null;
/** 缓存有效期：10 分钟。 */
const CACHE_TTL_MS = 10 * 60 * 1000;

/** 环境变量强制覆盖：PERSONABOT_REGION=cn|global。 */
function envOverride(): { isChina: boolean; country: string | null } | null {
  const raw = (process.env.PERSONABOT_REGION ?? "").trim().toLowerCase();
  if (!raw) return null;
  if (raw === "cn" || raw === "china" || raw === "zh") return { isChina: true, country: "CN" };
  if (raw === "global" || raw === "intl" || raw === "en") return { isChina: false, country: null };
  return null;
}

/** 检测部署地域（带缓存）。force=true 时重新检测。 */
export async function detectRegion(opts: { force?: boolean; timeoutMs?: number } = {}): Promise<RegionInfo> {
  if (!opts.force && cache && Date.now() - cache.checkedAt < CACHE_TTL_MS) return cache;
  const checkedAt = Date.now();

  const override = envOverride();
  if (override) {
    cache = {
      isChina: override.isChina,
      country: override.country,
      ip: null,
      source: "override",
      message: `已通过 PERSONABOT_REGION 强制指定为${override.isChina ? "中国大陆" : "境外"}`,
      checkedAt,
    };
    return cache;
  }

  const timeoutMs = opts.timeoutMs ?? 5000;
  const lookup = await lookupIpRegion(timeoutMs);
  if (lookup?.country) {
    const isChina = CHINA_CODES.has(lookup.country.toUpperCase());
    cache = {
      isChina,
      country: lookup.country.toUpperCase(),
      ip: lookup.ip,
      source: "ip",
      message: isChina ? `检测到部署在中国大陆（${lookup.country}）` : `检测到部署在境外（${lookup.country}）`,
      checkedAt,
    };
    return cache;
  }

  const probed = await probeRegionByConnectivity();
  if (probed !== null) {
    cache = {
      isChina: probed,
      country: null,
      ip: null,
      source: "probe",
      message: probed ? "GitHub 不可达、AtomGit 可达，按中国大陆处理" : "GitHub 可达，按境外处理",
      checkedAt,
    };
    logger.info({ isChina: probed }, "region detected by connectivity probe");
    return cache;
  }

  cache = {
    isChina: true,
    country: null,
    ip: null,
    source: "default",
    message: "无法获取公网 IP 归属，默认按中国大陆处理（可在设置中强制指定）",
    checkedAt,
  };
  return cache;
}

/** 清空缓存（测试与「重新检测」按钮用）。 */
export function resetRegionCache(): void {
  cache = null;
}
