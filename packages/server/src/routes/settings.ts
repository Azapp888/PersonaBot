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

/** 对外呈现设置：剔除敏感字段明文，只保留 *Set 标记。 */
function present(settings: AppSettings) {
  const { paintingApiKey, githubToken, ...rest } = settings;
  return { ...rest, paintingApiKeySet: !!paintingApiKey, githubTokenSet: !!githubToken };
}

export async function settingsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/settings", { preHandler: [app.authenticate] }, async () => {
    return present(settingsService.get());
  });

  app.put("/api/settings", { preHandler: [app.authenticate] }, async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const allowed = new Set(settingKeys());
    const patch: Record<string, unknown> = {};
    const rejected: string[] = [];
    const invalid: string[] = [];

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
        invalid.push(key);
        continue;
      }
      if (URL_SETTING_KEYS.has(key) && normalized) {
        try {
          // 这些地址会被服务端带上已保存的 API Key / Token 去请求，必须拒绝私网与内嵌凭据。
          patch[key] = assertHttpUrl(normalized, key, { allowPrivate: false });
        } catch {
          invalid.push(key);
          continue;
        }
      } else {
        patch[key] = normalized;
      }
    }

    if (rejected.length) sysLog.warn("system", "设置写入被忽略：未知字段", { stage: "settings" }, { rejected });
    if (invalid.length) sysLog.warn("system", "设置写入被忽略：类型或地址非法", { stage: "settings" }, { invalid });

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
