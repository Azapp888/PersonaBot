import { INSECURE_DEFAULTS, config, securityIssues } from "../config";
import { settingRepo } from "../db/repos/settings";
import { modelRepo } from "../db/repos/models";
import { providerRepo } from "../db/repos/providers";
import { personaRepo } from "../db/repos/personas";
import { botRepo } from "../db/repos/bots";
import { PRESET_LABELS, PROVIDER_DEFAULT_BASE } from "../llm/provider-classify";

/**
 * 初始化引导（Setup Wizard）。
 *
 * 目标：安装完成后不必先读文档去逐个建模型，直接进引导页按顺序把
 * 「安全基线 → 模型提供商 → 启用模型 → 首个角色」走完即可开始使用。
 *
 * 状态只用一个 settings 键，避免新增表：
 * - 未写入：兼容升级上来的老库 —— 已有启用模型即视为已完成，不会被强制拉去引导；
 * - `pending`：显式要求重新走引导（设置页的「重新运行引导」）；
 * - `done`：已完成，记录完成时间。
 */
const SETUP_STATE_KEY = "setupState";
const SETUP_COMPLETED_AT_KEY = "setupCompletedAt";

export type SetupState = "pending" | "done";
export type SetupStep = "security" | "provider" | "model" | "persona" | "platform" | "done";

export interface SetupSecurityCheck {
  isProd: boolean;
  /** 明文管理密码仍是默认值（设置了 ADMIN_PASSWORD_HASH 时视为已加固）。 */
  passwordIsDefault: boolean;
  jwtSecretIsPlaceholder: boolean;
  encryptionKeyIsPlaceholder: boolean;
  /** 面向人的问题列表，与启动时的安全告警同源。 */
  issues: string[];
}

export interface SetupCounts {
  providers: number;
  models: number;
  modelsEnabled: number;
  personas: number;
  bots: number;
}

export interface SetupStatus {
  initialized: boolean;
  completedAt: string | null;
  security: SetupSecurityCheck;
  counts: SetupCounts;
  /** 继续引导时建议停在哪一步。 */
  suggestedStep: SetupStep;
}

export interface SetupPreset {
  vendor: string;
  label: string;
  /** 默认 Base URL；自定义 / Mock 为空，由用户在表单里填写。 */
  apiBase: string;
}

/** 引导页里提供商的展示顺序：先国内常用，再国际厂商，最后自定义。 */
const PRESET_ORDER = [
  "deepseek",
  "openai",
  "anthropic",
  "google",
  "dashscope",
  "moonshot",
  "zhipu",
  "siliconflow",
  "volcengine",
  "qianfan",
  "tencent",
  "spark",
  "xai",
  "openrouter",
  "opencode",
  "minimax",
  "custom",
  "mock",
];

function isPlaceholder(list: readonly string[], value: string): boolean {
  return (list as readonly string[]).includes(value);
}

function state(): SetupState | null {
  const raw = settingRepo.get(SETUP_STATE_KEY);
  return raw === "done" || raw === "pending" ? raw : null;
}

function counts(): SetupCounts {
  const models = modelRepo.list();
  return {
    providers: providerRepo.list().length,
    models: models.length,
    modelsEnabled: models.filter((m) => m.enabled).length,
    personas: personaRepo.list().length,
    bots: botRepo.list().length,
  };
}

function security(): SetupSecurityCheck {
  return {
    isProd: config.isProd,
    passwordIsDefault:
      !config.admin.passwordHash && isPlaceholder(INSECURE_DEFAULTS.adminPassword, config.admin.password),
    jwtSecretIsPlaceholder: isPlaceholder(INSECURE_DEFAULTS.jwtSecret, config.admin.jwtSecret),
    encryptionKeyIsPlaceholder: isPlaceholder(INSECURE_DEFAULTS.encryptionKey, config.encryptionKey),
    issues: securityIssues(),
  };
}

function suggestedStep(c: SetupCounts): SetupStep {
  if (c.modelsEnabled === 0) return "provider";
  if (c.personas === 0) return "persona";
  if (c.bots === 0) return "platform";
  return "done";
}

export const setupService = {
  /** 公开探测用：只暴露「是否已完成初始化」，供登录页与前端守卫生效。 */
  isInitialized(): boolean {
    const current = state();
    if (current === "done") return true;
    if (current === "pending") return false;
    // 没有显式状态：老库（升级场景）只要已有启用模型就视为已完成
    return modelRepo.list().some((m) => m.enabled);
  },

  status(): SetupStatus {
    const c = counts();
    const completedAt = settingRepo.get(SETUP_COMPLETED_AT_KEY);
    return {
      initialized: this.isInitialized(),
      completedAt: completedAt || null,
      security: security(),
      counts: c,
      suggestedStep: suggestedStep(c),
    };
  },

  /**
   * 进入引导时调用（幂等）：把「尚未显式表态」的状态固化为 pending。
   *
   * 否则会出现这种自相矛盾的路径：引导里刚启用第一个模型，
   * 「无显式状态 + 有启用模型即视为完成」的兼容逻辑立刻把用户踢出引导。
   */
  begin(): SetupStatus {
    if (state() === null) settingRepo.set(SETUP_STATE_KEY, "pending");
    return this.status();
  },

  complete(): SetupStatus {
    const ts = new Date().toISOString();
    settingRepo.setMany({ [SETUP_STATE_KEY]: "done", [SETUP_COMPLETED_AT_KEY]: ts });
    return this.status();
  },

  /** 重新运行引导：显式置为 pending，即使库里已有模型也不会被判定为已完成。 */
  restart(): SetupStatus {
    settingRepo.set(SETUP_STATE_KEY, "pending");
    // 清掉完成时间，便于前端展示「本次引导」而不是上一轮的时间
    settingRepo.set(SETUP_COMPLETED_AT_KEY, "");
    return this.status();
  },

  /** 引导页用的提供商预设（含默认 Base URL，避免前端硬编码一份）。 */
  presets(): SetupPreset[] {
    return PRESET_ORDER.filter((vendor) => vendor === "custom" || vendor === "mock" || vendor in PROVIDER_DEFAULT_BASE).map(
      (vendor) => ({
        vendor,
        label: PRESET_LABELS[vendor] ?? vendor,
        apiBase: PROVIDER_DEFAULT_BASE[vendor] ?? "",
      }),
    );
  },
};
