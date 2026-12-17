import { config as loadEnv } from "dotenv";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isHashed } from "./utils/password";

loadEnv();

function str(key: string, fallback: string): string {
  const v = process.env[key];
  return v === undefined || v === "" ? fallback : v;
}

function num(key: string, fallback: number): number {
  const v = process.env[key];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 从当前文件向上查找 monorepo 根目录（含 pnpm-workspace.yaml），保证 data/logs 落在仓库根。 */
function findRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

const rootDir = findRoot(__dirname);

function resolveDir(value: string): string {
  return resolve(rootDir, value);
}

/**
 * 不安全的默认值：内置兜底值 + `.env.example` 里的占位文案。
 *
 * 二者都属于「安装完还没改」的状态：占位文案看似随机，实际是人人都知道的常量，
 * 直接拿去签发 JWT 或加密 ClientSecret 与默认值等价。生产环境命中任意一项都拒绝启动；
 * 初始化引导页据此给出安全基线提示。
 */
export const INSECURE_DEFAULTS = {
  adminPassword: ["changeme"],
  jwtSecret: ["personabot-dev-secret-change-me", "please-change-this-jwt-secret-to-a-long-random-string"],
  encryptionKey: ["personabot-dev-encryption-key", "please-change-this-encryption-key"],
} as const;

const DEFAULT_ADMIN_PASSWORD = INSECURE_DEFAULTS.adminPassword[0];
const DEFAULT_JWT_SECRET = INSECURE_DEFAULTS.jwtSecret[0];
const DEFAULT_ENCRYPTION_KEY = INSECURE_DEFAULTS.encryptionKey[0];

/**
 * 解析 TRUST_PROXY：空 = 关闭；数字 / "true" = 信任最近 N 跳；其余（IP、CIDR、逗号列表）= 可信代理地址。
 *
 * 曾经的实现是 `=== "1"` 然后当成布尔 `true`，而布尔 true 在 Fastify 语义里是「信任全部代理」，
 * 会取 X-Forwarded-For 的最左值（客户端可自填）作为 request.ip，等于把 IP 维度限流交给攻击者。
 * 另外 "true" 这种常见写法以前被静默忽略，导致反向代理后所有请求都是同一个 IP。
 */
export function parseTrustProxy(raw: string): boolean | number | string {
  const value = raw.trim();
  if (!value) return false;
  if (/^\d+$/.test(value)) return Number(value);
  if (value.toLowerCase() === "true") return 1; // 与 "1" 等价：只信任一跳
  return value;
}


export const config = {
  nodeEnv: str("NODE_ENV", "development"),
  get isProd(): boolean {
    return this.nodeEnv === "production";
  },
  host: str("HOST", "0.0.0.0"),
  port: num("PORT", 3000),
  logLevel: str("LOG_LEVEL", "info"),

  admin: {
    username: str("ADMIN_USERNAME", "admin"),
    password: str("ADMIN_PASSWORD", DEFAULT_ADMIN_PASSWORD),
    // 可选：`scrypt$salt$hash` 形式的密码哈希，设置后优先于明文密码校验
    passwordHash: str("ADMIN_PASSWORD_HASH", ""),
    jwtSecret: str("JWT_SECRET", DEFAULT_JWT_SECRET),
    tokenTtl: str("JWT_TTL", "7d"),
    /**
     * Cookie 的 Secure 属性策略：
     * - auto（默认）：按**本次请求的实际协议**决定（request.protocol，受 TRUST_PROXY 约束）
     * - true / false：强制开启 / 关闭
     *
     * 旧实现是 `secure: isProd`：production + 明文 HTTP（docker-compose 默认组合）时
     * 浏览器不会回传 Secure cookie，于是登录 200 之后所有请求 401。
     * 这里不能简单改成 `false`——那会在 https 部署下丢掉 Secure 语义。
     */
    cookieSecure: parseCookieSecure(str("COOKIE_SECURE", "auto")),
  },

  encryptionKey: str("ENCRYPTION_KEY", DEFAULT_ENCRYPTION_KEY),

  // 允许携带凭据访问 API 的来源（逗号分隔）。为空时仅允许同源（由 CORS 反射同源）。
  corsOrigins: str("CORS_ORIGINS", "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),

  // 仅当服务部署在可信反向代理之后时才设置（参考 Fastify trustProxy）：
  //   ""（默认）→ false，不信任任何转发头
  //   "1" / "2" / "true" → 跳数（信任最近 N 跳）；**不要**映射成布尔 true，那等于信任全部代理，
  //                        客户端自填的 X-Forwarded-For 最左值就会被当作真实 IP，从而绕过登录限流
  //   10.0.0.0/8 / 逗号列表 → 原样交给 Fastify 当可信代理地址
  trustProxy: parseTrustProxy(str("TRUST_PROXY", "")),

  dataDir: resolveDir(str("DATA_DIR", "./data")),
  logDir: resolveDir(str("LOG_DIR", "./logs")),

  qq: {
    apiBase: str("QQ_API_BASE", "https://api.sgroup.qq.com"),
    tokenUrl: str("QQ_TOKEN_URL", "https://bots.qq.com/app/getAppAccessToken"),
    intents: num("QQ_INTENTS", 1 << 25),
  },

  // 绘制 / 主动消息 / 缓存等默认值，可被 settings 表覆盖
  defaults: {
    adminPort: num("PORT", 3000),
    paintingGlobalDailyLimit: 50,
    paintingPersonaDailyLimit: 1,
    skillUpdateCron: "0 */6 * * *",
    messageDebounceMs: 1200,
    memoryInjectConversationLimit: 40,
    splitMessages: true,
    splitMaxMessages: 4,
    timezone: str("TIMEZONE", "Asia/Shanghai"),
    dailyMessageEnabled: true,
    dailyMessageHour: num("DAILY_MESSAGE_HOUR", 9),
    // 每个用户每天最多发送的每日问候条数
    dailyMessageMaxPerDay: num("DAILY_MESSAGE_MAX_PER_DAY", 1),
    // 同一用户两次每日问候之间的最小间隔（分钟）
    dailyMessageMinGapMinutes: num("DAILY_MESSAGE_MIN_GAP_MINUTES", 240),
    contextRecentRounds: num("CONTEXT_RECENT_ROUNDS", 10),
    contextSummaryEnabled: true,
    // 会话历史保留的最大消息条数（超出后裁剪最旧的，避免单会话 JSON 无限增长）
    conversationMaxMessages: num("CONVERSATION_MAX_MESSAGES", 400),
    guardrailEnabled: true,
    fileHandlingEnabled: true,
    fileMaxBytes: num("FILE_MAX_BYTES", 2_000_000),
    // 聊天里的命令前缀。**显式留空 = 关闭前缀命令入口**（与 .env.example / README 的说明一致）；
    // 只有完全未设置该环境变量时才回退到默认 "/sh"。不能用 str()：它会把 "" 当成「未设置」，
    // 于是「清空前缀」反而恢复成 /sh，安全开关失效。
    agentShellPrefix: process.env.AGENT_SHELL_PREFIX === undefined ? "/sh" : process.env.AGENT_SHELL_PREFIX.trim(),
    agentShellTimeoutMs: num("AGENT_SHELL_TIMEOUT_MS", 15000),
    agentShellMaxOutputChars: num("AGENT_SHELL_MAX_OUTPUT_CHARS", 3500),
    // 允许使用服务器 Agent 的用户白名单（逗号/换行分隔的 QQ 号）。
    // 留空表示不开放：空名单不再等于「允许所有人」，而是任何人都不能触发命令/调用 shell 工具。
    agentShellAllowedUsers: str("AGENT_SHELL_ALLOWED_USERS", ""),
    // 敏感词过滤（可选）：命中用户消息时按策略处理，默认关闭
    keywordFilterEnabled: false,
    keywordFilterAction: "block" as string, // block | replace
    keywordFilterWords: "",
    // 记忆文件 AI 追加：用户手改后仍允许 AI 在追加区累积（默认关闭）
    memoryFileAppendEnabled: false,
    // 日记忆保留天数：三日记忆生成后剪掉更早的日记忆（原子事实不受影响）
    memoryDailyRetainDays: num("MEMORY_DAILY_RETAIN_DAYS", 2),
    // 进入核心记忆（受保护区）的最低重要性
    memoryCoreImportance: num("MEMORY_CORE_IMPORTANCE", 8),
    // 核心记忆注入条数上限
    memoryCoreMaxFacts: num("MEMORY_CORE_MAX_FACTS", 40),
    // 单个记忆文件注入 system prompt 的字节上限（保尾弃头）
    memoryFileMaxBytes: num("MEMORY_FILE_MAX_BYTES", 4096),
    // 记忆文件增量注入：内容未变化时只注入占位提示
    memoryFileIncremental: true,
    // 对话中实时提炼原子事实（约定/偏好/重要事件）
    realtimeFactEnabled: true,
    // 每日为角色生成当日日程
    scheduleEnabled: true,
    // 每日生成日程的小时（0-23）
    scheduleGenerateHour: num("SCHEDULE_GENERATE_HOUR", 0),
    // 主动消息智能规划：由全局模型按近期热度决定下次主动时间 / 条数 / 每条的篇幅
    proactiveSmartPlanEnabled: str("PROACTIVE_SMART_PLAN", "true") !== "false",
    proactivePlanWindowHours: num("PROACTIVE_PLAN_WINDOW_HOURS", 72),
    proactivePlanMinGapMinutes: num("PROACTIVE_PLAN_MIN_GAP_MINUTES", 30),
    proactivePlanMaxGapHours: num("PROACTIVE_PLAN_MAX_GAP_HOURS", 48),
    proactivePlanMaxQuota: num("PROACTIVE_PLAN_MAX_QUOTA", 6),
    // 一键更新：展示用仓库地址与跟踪分支（实际更新以地域选择的镜像为准）
    updateRepoUrl: str("UPDATE_REPO_URL", "https://github.com/Azapp888/PersonaBot"),
    updateBranch: str("UPDATE_BRANCH", "main"),
    // 更新镜像来源：auto（国内 AtomGit / 境外 GitHub）| atomgit | github | custom
    updateMirrorSource: str("UPDATE_MIRROR_SOURCE", "auto"),
    // 会话超时时间（分钟）：longTermPoints 超时后迁移到核心记忆
    sessionTimeoutMinutes: num("SESSION_TIMEOUT_MINUTES", 30),
    // 主模型不支持读图时，用该视觉副模型把图片转述为文本（models 表 id）；留空自动选择
    visionFallbackModelId: str("VISION_FALLBACK_MODEL_ID", ""),
    // 全局模型：记忆总结 / 上下文压缩 / 日程 / 画像 / 主动规划等后台任务统一使用（models 表 id）；留空回退首个启用模型
    globalModelId: str("GLOBAL_MODEL_ID", ""),
    // 每日 token 预算（0 表示不限制），以及超限策略 block|degrade
    tokenDailyBudget: num("TOKEN_DAILY_BUDGET", 0),
    tokenBudgetAction: str("TOKEN_BUDGET_ACTION", "block"),
    tokenBudgetFallbackModelId: str("TOKEN_BUDGET_FALLBACK_MODEL_ID", ""),
  },
};

/** 解析 COOKIE_SECURE：auto（默认，按请求协议）/ true / false。 */
export function parseCookieSecure(raw: string): "auto" | boolean {
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  return "auto";
}

export function ensureRuntimeDirs(): void {
  for (const dir of [config.dataDir, config.logDir]) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }
}

function isPlaceholder(list: readonly string[], value: string): boolean {
  return (list as readonly string[]).includes(value);
}

/**
 * 校验安全相关配置，返回问题列表。
 * 生产环境若仍在使用默认密钥会拒绝启动，避免密钥可预测导致鉴权/加密被绕过。
 */
export function securityIssues(): string[] {
  const issues: string[] = [];
  // 配置了**合法**的 ADMIN_PASSWORD_HASH 时明文密码不再参与校验，「默认密码」的风险随之消失。
  // 但「非空且格式非法」不等于已加固：那种值既不参与哈希校验，又会让下面的默认口令检查被跳过，
  // 结果是一个谁都没告警的半配置状态，必须单独报出来。
  if (config.admin.passwordHash && !isHashed(config.admin.passwordHash)) {
    issues.push("ADMIN_PASSWORD_HASH 格式非法（应为 scrypt$<saltHex>$<hashHex>），该值不会被接受，登录将失败");
  }
  if (!config.admin.passwordHash && isPlaceholder(INSECURE_DEFAULTS.adminPassword, config.admin.password)) {
    issues.push("ADMIN_PASSWORD 仍为默认值 changeme");
  }
  if (isPlaceholder(INSECURE_DEFAULTS.jwtSecret, config.admin.jwtSecret)) {
    issues.push("JWT_SECRET 仍是示例/默认值");
  } else if (config.admin.jwtSecret.length < 16) {
    issues.push("JWT_SECRET 长度不足 16，建议使用 32 位以上随机字符串");
  }
  if (isPlaceholder(INSECURE_DEFAULTS.encryptionKey, config.encryptionKey)) {
    issues.push("ENCRYPTION_KEY 仍是示例/默认值");
  } else if (config.encryptionKey.length < 16) {
    issues.push("ENCRYPTION_KEY 长度不足 16，建议使用 32 位以上随机字符串");
  }
  return issues;
}
