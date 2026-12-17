import { config } from "../config";
import { settingRepo } from "../db/repos/settings";
import { encryptSecret, tryDecryptSecret } from "../utils/crypto";
import type { AppSettings } from "../types";

/**
 * 需要加密存储的设置项（如绘画 API Key、GitHub Token）。
 * 这些字段在数据库中加密落盘，读取时解密；对外 API 永远只返回是否已设置。
 */
export const SENSITIVE_SETTING_KEYS = ["paintingApiKey", "githubToken"] as const;
type SensitiveKey = (typeof SENSITIVE_SETTING_KEYS)[number];

function isSensitive(key: string): key is SensitiveKey {
  return (SENSITIVE_SETTING_KEYS as readonly string[]).includes(key);
}

function defaultSettings(): AppSettings {
  return {
    adminPort: config.defaults.adminPort,
    botServiceNote: "Bot 服务独立进程运行，支持 systemd / pm2 管理。",
    cacheEnabled: true,
    memoryInjectConversationLimit: config.defaults.memoryInjectConversationLimit,
    paintingGlobalDailyLimit: config.defaults.paintingGlobalDailyLimit,
    paintingPersonaDailyLimit: config.defaults.paintingPersonaDailyLimit,
    paintingEnabled: true,
    paintingProvider: "openai",
    paintingApiBase: "https://api.openai.com/v1",
    paintingApiKey: "",
    paintingModel: "gpt-image-1",
    paintingSize: "1024x1024",
    skillRepoUrl: "",
    skillBranch: "main",
    githubToken: "",
    skillUpdateCron: config.defaults.skillUpdateCron,
    messageDebounceMs: config.defaults.messageDebounceMs,
    splitMessages: config.defaults.splitMessages,
    splitMaxMessages: config.defaults.splitMaxMessages,
    timezone: config.defaults.timezone,
    dailyMessageEnabled: config.defaults.dailyMessageEnabled,
    dailyMessageHour: config.defaults.dailyMessageHour,
    dailyMessageMaxPerDay: config.defaults.dailyMessageMaxPerDay,
    dailyMessageMinGapMinutes: config.defaults.dailyMessageMinGapMinutes,
    contextRecentRounds: config.defaults.contextRecentRounds,
    contextSummaryEnabled: config.defaults.contextSummaryEnabled,
    conversationMaxMessages: config.defaults.conversationMaxMessages,
    guardrailEnabled: config.defaults.guardrailEnabled,
    fileHandlingEnabled: config.defaults.fileHandlingEnabled,
    fileMaxBytes: config.defaults.fileMaxBytes,
    agentShellPrefix: config.defaults.agentShellPrefix,
    agentShellTimeoutMs: config.defaults.agentShellTimeoutMs,
    agentShellMaxOutputChars: config.defaults.agentShellMaxOutputChars,
    agentShellAllowedUsers: config.defaults.agentShellAllowedUsers,
    keywordFilterEnabled: config.defaults.keywordFilterEnabled,
    keywordFilterAction: config.defaults.keywordFilterAction,
    keywordFilterWords: config.defaults.keywordFilterWords,
    memoryFileAppendEnabled: config.defaults.memoryFileAppendEnabled,
    memoryDailyRetainDays: config.defaults.memoryDailyRetainDays,
    memoryCoreImportance: config.defaults.memoryCoreImportance,
    memoryCoreMaxFacts: config.defaults.memoryCoreMaxFacts,
    memoryFileMaxBytes: config.defaults.memoryFileMaxBytes,
    memoryFileIncremental: config.defaults.memoryFileIncremental,
    realtimeFactEnabled: config.defaults.realtimeFactEnabled,
    scheduleEnabled: config.defaults.scheduleEnabled,
    scheduleGenerateHour: config.defaults.scheduleGenerateHour,
    proactiveSmartPlanEnabled: config.defaults.proactiveSmartPlanEnabled,
    proactivePlanWindowHours: config.defaults.proactivePlanWindowHours,
    proactivePlanMinGapMinutes: config.defaults.proactivePlanMinGapMinutes,
    proactivePlanMaxGapHours: config.defaults.proactivePlanMaxGapHours,
    proactivePlanMaxQuota: config.defaults.proactivePlanMaxQuota,
    updateRepoUrl: config.defaults.updateRepoUrl,
    updateBranch: config.defaults.updateBranch,
    updateMirrorSource: config.defaults.updateMirrorSource,
    visionFallbackModelId: config.defaults.visionFallbackModelId,
    globalModelId: config.defaults.globalModelId,
    tokenDailyBudget: config.defaults.tokenDailyBudget,
    tokenBudgetAction: config.defaults.tokenBudgetAction,
    tokenBudgetFallbackModelId: config.defaults.tokenBudgetFallbackModelId,
  };
}

type SettingKey = keyof AppSettings;

/** 允许写入的字段白名单（= AppSettings 的键）。设置接口据此拒绝任意字段落库。 */
export function settingKeys(): string[] {
  return Object.keys(defaultSettings());
}

/**
 * 数值型设置的允许区间（A-07）。
 *
 * 之前只校验「是有限数」，于是 `dailyMessageHour=99/-1`、`tokenDailyBudget=-100`、
 * `conversationMaxMessages=-5`、`agentShellTimeoutMs=-1`、`memoryCoreImportance=1e9`
 * 全都能落库并被下游当真——负的条数/超时没有任何语义。
 */
const NUMBER_RANGES: Record<string, { min: number; max: number }> = {
  dailyMessageHour: { min: 0, max: 23 },
  scheduleGenerateHour: { min: 0, max: 23 },
  dailyMessageMaxPerDay: { min: 0, max: 100 },
  dailyMessageMinGapMinutes: { min: 0, max: 24 * 60 },
  paintingGlobalDailyLimit: { min: 0, max: 10_000 },
  paintingPersonaDailyLimit: { min: 0, max: 10_000 },
  messageDebounceMs: { min: 0, max: 60_000 },
  splitMaxMessages: { min: 1, max: 20 },
  contextRecentRounds: { min: 1, max: 200 },
  conversationMaxMessages: { min: 10, max: 10_000 },
  memoryInjectConversationLimit: { min: 1, max: 500 },
  fileMaxBytes: { min: 1024, max: 100_000_000 },
  agentShellTimeoutMs: { min: 1000, max: 600_000 },
  agentShellMaxOutputChars: { min: 200, max: 100_000 },
  memoryDailyRetainDays: { min: 1, max: 365 },
  memoryCoreImportance: { min: 1, max: 10 },
  memoryCoreMaxFacts: { min: 1, max: 1000 },
  memoryFileMaxBytes: { min: 256, max: 1_000_000 },
  proactivePlanWindowHours: { min: 1, max: 24 * 30 },
  proactivePlanMinGapMinutes: { min: 1, max: 24 * 60 },
  proactivePlanMaxGapHours: { min: 1, max: 24 * 14 },
  proactivePlanMaxQuota: { min: 1, max: 10 },
  tokenDailyBudget: { min: 0, max: 1_000_000_000 },
  adminPort: { min: 1, max: 65_535 },
};

/** 把数值夹到允许区间；没有区间定义的原样返回。 */
export function clampSettingNumber(key: string, value: number): number {
  const range = NUMBER_RANGES[key];
  if (!range) return value;
  return Math.min(range.max, Math.max(range.min, value));
}

/** 字段类型校验：按默认值的类型判断，拒绝把对象/数组塞进标量配置。 */
export function coerceSettingValue(key: string, value: unknown): string | null {
  if (!(settingKeys() as string[]).includes(key)) return null;
  const fallback = (defaultSettings() as any)[key];
  if (typeof fallback === "number") {
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n)) return null;
    // A-07：越界值直接 clamp 到边界（而不是静默保存一个负数）
    return String(clampSettingNumber(key, n));
  }
  if (typeof fallback === "boolean") {
    if (typeof value === "boolean") return value ? "true" : "false";
    if (value === "true" || value === "1") return "true";
    if (value === "false" || value === "0") return "false";
    return null;
  }
  if (typeof value === "string") return value;
  return null;
}

function coerce<K extends SettingKey>(key: K, raw: string): AppSettings[K] {
  const fallback = defaultSettings()[key];
  if (typeof fallback === "number") {
    const n = Number(raw);
    // 历史库里可能已经存了越界值，读取时同样夹一次，避免下游拿到 -5
    return (Number.isFinite(n) ? clampSettingNumber(key, n) : fallback) as AppSettings[K];
  }
  if (typeof fallback === "boolean") {
    return (raw === "true" || raw === "1") as AppSettings[K];
  }
  return raw as AppSettings[K];
}

export const settingsService = {
  get(): AppSettings {
    const stored = settingRepo.all();
    const result = defaultSettings();
    for (const key of Object.keys(result) as SettingKey[]) {
      if (stored[key] !== undefined) {
        (result as any)[key] = coerce(key, stored[key]);
      }
    }
    for (const key of SENSITIVE_SETTING_KEYS) {
      if (result[key]) result[key] = tryDecryptSecret(result[key], { setting: key });
    }
    return result;
  },
  update(patch: Partial<AppSettings>): AppSettings {
    const entries: Record<string, string> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === null) continue;
      const value = String(v);
      // 敏感字段加密落盘；空字符串表示不修改（由调用方过滤）
      entries[k] = isSensitive(k) && value ? encryptSecret(value) : value;
    }
    if (Object.keys(entries).length) settingRepo.setMany(entries);
    return this.get();
  },
};
