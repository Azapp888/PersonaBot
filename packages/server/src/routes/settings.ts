import type { FastifyInstance } from "fastify";
import { coerceSettingValue, settingKeys, settingsService } from "../settings/service";
import { rescheduleSkillUpdate } from "../cron/scheduler";
import { config } from "../config";
import { sysLog } from "../logging";
import { assertHttpUrl } from "../utils/url";
import { auditFromRequest } from "../audit/log";
import type { AppSettings } from "../types";

/** 需要按 URL 校验的设置项。 */
const URL_SETTING_KEYS = new Set(["paintingApiBase", "updateRepoUrl", "skillRepoUrl"]);

/**
 * 时区是否可被 Intl 接受（也接受 "server"/"system"/"local" 这类跟随服务器的别名）。
 * 用一次真实格式化来判定，避免自己维护 IANA 列表。
 */
export function isValidTimezone(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  if (v === "server" || v === "system" || v === "local") return true;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/** 对外呈现设置：剔除敏感字段明文，只保留 *Set 标记。 */
function present(settings: AppSettings) {
  const { paintingApiKey, githubToken, ...rest } = settings;
  return { ...rest, paintingApiKeySet: !!paintingApiKey, githubTokenSet: !!githubToken };
}

export async function settingsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/settings", { preHandler: [app.authenticate] }, async () => {
    return present(settingsService.get());
  });

  app.put("/api/settings", { preHandler: [app.authenticate] }, async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const allowed = new Set(settingKeys());
    const patch: Record<string, unknown> = {};
    const rejected: string[] = [];
    const invalid: Array<{ key: string; message: string }> = [];

    for (const [key, value] of Object.entries(body)) {
      // 字段白名单：未知键一律丢弃，避免任意字段落库污染后续版本
      if (!allowed.has(key)) {
        rejected.push(key);
        continue;
      }
      // 空字符串表示不修改敏感字段
      if ((key === "paintingApiKey" || key === "githubToken") && !value) continue;
      const normalized = coerceSettingValue(key, value);
      if (normalized === null) {
        invalid.push({ key, message: `${key} 的值不合法` });
        continue;
      }
      if (URL_SETTING_KEYS.has(key) && normalized) {
        try {
          // 这些地址会被服务端带上已保存的 API Key / Token 去请求，必须拒绝私网与内嵌凭据。
          patch[key] = assertHttpUrl(normalized, key, { allowPrivate: false });
        } catch {
          invalid.push({ key, message: `${key} 不是合法的公网 http/https 地址` });
          continue;
        }
      } else if (key === "timezone" && normalized) {
        // A-08：时区必须是合法 IANA 名，否则整条时间链路会拿不到偏移
        // （旧行为：Mars/Olympus 照收，之后 /api/system/time 里 timezone 与 utcOffsetMinutes 自相矛盾）。
        if (!isValidTimezone(normalized)) {
          invalid.push({ key, message: "时区不合法，请使用 IANA 名称，如 Asia/Shanghai" });
          continue;
        }
        patch[key] = normalized;
      } else {
        patch[key] = normalized;
      }
    }

    if (rejected.length) sysLog.warn("system", "设置写入被忽略：未知字段", { stage: "settings" }, { rejected });

    // 非法值整批拒绝，一个字段都不写。
    // 旧行为是 invalid.push 后 continue：该键被静默丢弃，其余字段照常落库并返回 200 ——
    // 调用方以为保存成功（实测 PUT timezone:"Mars/Olympus" → 200，回读仍是旧值）。
    // 选「整批拒绝」而不是「只拒非法键」：避免出现「返回 400 但别的字段已经写进去」的
    // 更糟状态，让调用方能安全地原样重试整个表单。
    if (invalid.length) {
      sysLog.warn(
        "system",
        "设置写入被拒绝：存在非法值",
        { stage: "settings" },
        { invalid: invalid.map((i) => i.key) },
      );
      return reply.code(400).send({
        error: "bad_request",
        message: invalid[0].message,
        invalid: invalid.map((i) => i.key),
        details: invalid,
      });
    }

    const updated = settingsService.update(patch as Partial<AppSettings>);
    if (patch.skillUpdateCron) {
      // 先落库再重排定时器，否则重排读到的仍是旧值，本次修改的 cron 不生效。
      rescheduleSkillUpdate();
    }
    auditFromRequest(request, "settings.update", "settings", {
      keys: Object.keys(patch),
      rejected,
      invalid,
    });
    return present(updated);
  });

  app.get("/api/system/info", { preHandler: [app.authenticate] }, async () => {
    const mem = process.memoryUsage();
    return {
      nodeVersion: process.version,
      platform: process.platform,
      uptimeSeconds: Math.round(process.uptime()),
      memoryRssMb: Number((mem.rss / 1024 / 1024).toFixed(1)),
      memoryHeapMb: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
      dataDir: config.dataDir,
      logDir: config.logDir,
      cachePolicy: "System Prompt 前缀稳定 + 只追加会话 + 摘要追加末尾",
    };
  });
}
