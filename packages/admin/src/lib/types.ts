/** 内置提供商预设 id（provider 字段本身是自由字符串，预设仅用于快速选择）。 */
export type BuiltinProvider =
  | "openai"
  | "anthropic"
  | "deepseek"
  | "volcengine"
  | "google"
  | "dashscope"
  | "moonshot"
  | "zhipu"
  | "minimax"
  | "qianfan"
  | "tencent"
  | "spark"
  | "xai"
  | "openrouter"
  | "siliconflow"
  | "opencode"
  | "custom"
  | "mock";

/** 提供商标识：内置预设或用户自定义名称。 */
export type ModelProvider = BuiltinProvider | (string & {});
export type MemoryType = "daily" | "three_day" | "biweekly" | "monthly" | "imported" | "fact";

export type MemoryKind = "agreement" | "preference" | "fact" | "event" | "trivial";

export interface ProactiveRunResult {
  ok: boolean;
  enabled: boolean;
  forced: boolean;
  personas: number;
  profiles: number;
  sent: number;
  details: { personaId: string; personaName: string; userId: string; content: string }[];
  skipped: { persona: string; userId: string; reason: string }[];
  errors: string[];
}

export interface SystemTime {
  now: number;
  iso: string;
  formatted: string;
  date: string;
  time: string;
  weekday: string;
  timezone: string;
  utcOffsetMinutes: number;
}

export interface Personality {
  traits: string[];
  speakingStyle: string;
  catchphrases: string[];
  emotionalTendency: string;
  canPaint?: boolean;
}

export interface PersonaCommand {
  name: string;
  trigger: string;
  description: string;
  prompt: string;
}

export interface PaintingConfig {
  enabled: boolean;
  style: string;
  artistReference: string;
  characterDna: string;
  provider?: string;
  model?: string;
}

export interface Persona {
  id: string;
  name: string;
  avatar: string | null;
  description: string;
  systemPrompt: string;
  personality: Personality;
  skills: string[];
  commands: PersonaCommand[];
  paintingConfig: PaintingConfig;
  scheduleTemplate: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduleSegment {
  start: string;
  end: string;
  activity: string;
  note: string;
}

export interface PersonaSchedule {
  personaId: string;
  date: string;
  segments: ScheduleSegment[];
  createdAt: number;
}

export type BotPlatform = "qq" | "telegram" | "discord" | "slack" | "feishu" | "dingtalk";

export interface PlatformFieldDef {
  key: string;
  label: string;
  placeholder?: string;
  required?: boolean;
  secret?: boolean;
  help?: string;
}

export interface PlatformMeta {
  id: BotPlatform;
  label: string;
  short: string;
  mode: "gateway" | "polling" | "socket" | "webhook";
  description: string;
  docsUrl: string;
  consoleUrl: string;
  fields: PlatformFieldDef[];
  callbackPath?: string;
  notes: string[];
}

export interface Bot {
  id: string;
  name: string;
  platform: BotPlatform;
  platformLabel: string;
  platformMode: string;
  appId: string;
  personaId: string | null;
  personaName: string | null;
  modelId: string | null;
  modelName?: string | null;
  enabled: boolean;
  agentEnabled: boolean;
  proactiveEnabled: boolean;
  proactiveMaxMessages: number;
  searchEnabled: boolean;
  searchProviderId: string | null;
  clientSecretSet: boolean;
  configSet: string[];
  callbackPath: string | null;
  tokenExpiresAt: number | null;
  createdAt: number;
  updatedAt: number;
  gatewayState?: string;
  lastError?: string | null;
  connectedAt?: number | null;
}

export type SearchVendor = "volcengine" | "deepseek" | "tavily" | "bocha" | "exa" | "serper";

export interface SearchPreset {
  vendor: SearchVendor;
  label: string;
  description: string;
  apiBase: string;
  model: string | null;
  consoleUrl: string;
  keyHint: string;
}

export interface SearchProviderRecord {
  id: string;
  vendor: SearchVendor;
  label: string;
  apiBase: string | null;
  model: string | null;
  enabled: boolean;
  apiKeySet: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface ModelRecord {
  id: string;
  name: string;
  provider: ModelProvider;
  apiBase: string | null;
  modelId: string;
  temperature: number;
  maxTokens: number;
  enabled: boolean;
  supportsVision: boolean;
  apiKeySet: boolean;
  /** 提供商级自定义请求头；值支持 {{apiKey}} 占位符。 */
  headers?: Record<string, string> | null;
  /** 按「提供商地址」归类的派生字段 */
  providerKey?: string;
  providerLabel?: string;
  providerAddr?: string;
  providerKnown?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ProviderGroup {
  key: string;
  label: string;
  addr: string;
  vendor: string;
  known: boolean;
  models: number;
  credentials: number;
  visionModels: number;
  /** 提供商级配置记录 id；由 providers 表登记时存在。 */
  providerId?: string;
  /** 是否已保存提供商级密钥。 */
  apiKeySet?: boolean;
  /** 提供商级自定义请求头；值支持 {{apiKey}} 占位符。 */
  headers?: Record<string, string> | null;
}

export interface DiscoveredModel {
  id: string;
  created?: number | null;
  ownedBy?: string | null;
}

export interface Memory {
  id: string;
  personaId: string;
  userId: string;
  type: MemoryType;
  content: string;
  sourceDate: string;
  importance: number;
  pinned: boolean;
  kind: MemoryKind;
  origin: "daily" | "realtime";
  consolidatedInto: string | null;
  createdAt: number;
}

export interface MessageLog {
  id: string;
  time: number;
  iso: string;
  direction: "in" | "out";
  userId: string;
  personaId: string | null;
  personaName: string | null;
  botId: string | null;
  botName: string | null;
  content: string;
  invalid: boolean;
}

export interface LogPage {
  total: number;
  limit: number;
  offset: number;
  items: MessageLog[];
}

export interface LogFilterParams {
  personaId?: string;
  userId?: string;
  direction?: string;
  invalid?: boolean;
  q?: string;
  since?: number;
  until?: number;
}

export type SystemLogLevel = "debug" | "info" | "warn" | "error";

export type SystemLogCategory =
  | "model"
  | "pipeline"
  | "error"
  | "vision"
  | "memory"
  | "bot"
  | "memory_file"
  | "proactive"
  | "audit"
  | "system";

export interface SystemLogItem {
  id: string;
  time: number;
  iso: string;
  level: SystemLogLevel;
  category: SystemLogCategory;
  personaId: string | null;
  personaName: string | null;
  botId: string | null;
  botName: string | null;
  userId: string | null;
  modelId: string | null;
  provider: string | null;
  stage: string | null;
  message: string;
  detail: string | null;
  durationMs: number | null;
}

export interface SystemLogPage {
  total: number;
  limit: number;
  offset: number;
  items: SystemLogItem[];
}

export interface EventLogFilterParams {
  personaId?: string;
  userId?: string;
  level?: SystemLogLevel;
  category?: SystemLogCategory;
  modelId?: string;
  q?: string;
  since?: number;
  until?: number;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  type: "builtin" | "custom" | "github";
  version: string;
  source: string | null;
  content: string;
  enabled: boolean;
  updatedAt: number;
}

export interface AppSettings {
  adminPort: number;
  botServiceNote: string;
  cacheEnabled: boolean;
  memoryInjectConversationLimit: number;
  paintingGlobalDailyLimit: number;
  paintingPersonaDailyLimit: number;
  paintingEnabled: boolean;
  paintingProvider: string;
  paintingApiBase: string;
  paintingApiKey?: string;
  paintingApiKeySet?: boolean;
  paintingModel: string;
  paintingSize: string;
  skillRepoUrl: string;
  skillBranch: string;
  githubToken?: string;
  githubTokenSet?: boolean;
  skillUpdateCron: string;
  messageDebounceMs: number;
  splitMessages: boolean;
  splitMaxMessages: number;
  timezone: string;
  dailyMessageEnabled: boolean;
  dailyMessageHour: number;
  dailyMessageMaxPerDay: number;
  dailyMessageMinGapMinutes: number;
  contextRecentRounds: number;
  contextSummaryEnabled: boolean;
  conversationMaxMessages: number;
  guardrailEnabled: boolean;
  fileHandlingEnabled: boolean;
  fileMaxBytes: number;
  agentShellPrefix: string;
  agentShellTimeoutMs: number;
  agentShellMaxOutputChars: number;
  agentShellAllowedUsers: string;
  keywordFilterEnabled: boolean;
  keywordFilterAction: string;
  keywordFilterWords: string;
  memoryFileAppendEnabled: boolean;
  memoryDailyRetainDays: number;
  memoryCoreImportance: number;
  memoryCoreMaxFacts: number;
  memoryFileMaxBytes: number;
  memoryFileIncremental: boolean;
  realtimeFactEnabled: boolean;
  scheduleEnabled: boolean;
  scheduleGenerateHour: number;
  updateRepoUrl: string;
  updateBranch: string;
  visionFallbackModelId: string;
  /** 每日 token 预算：0 表示不限制。 */
  tokenDailyBudget: number;
  /** 超预算策略：block=本地拒答，degrade=切换到降级模型。 */
  tokenBudgetAction: string;
  /** 超预算降级使用的模型 id，留空则降级不可用。 */
  tokenBudgetFallbackModelId: string;
}

export interface BudgetStatus {
  enabled: boolean;
  limit: number;
  used: number;
  remaining: number;
  ratio: number;
  exceeded: boolean;
  action: "block" | "degrade";
  fallbackModelId: string | null;
  fallbackAvailable: boolean;
}

export interface MemoryTimelineDay {
  date: string;
  total: number;
  facts: number;
  pinned: number;
  avgImportance: number;
  byType: Record<string, number>;
  entries: Memory[];
}

export interface MemoryTimeline {
  total: number;
  days: MemoryTimelineDay[];
  filters: { since: string | null; days: number | null };
}

/** 开放 API 的外部用户（externalId 即会话 / 记忆中的 userId）。 */
export interface AppUser {
  id: string;
  externalId: string;
  displayName: string;
  note: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  keyCount?: number;
  activeKeyCount?: number;
}

/** 开放 API 密钥；明文只在创建响应中出现一次。 */
export interface ApiKey {
  id: string;
  name: string;
  keyPrefix: string;
  personaId: string;
  userId: string;
  enabled: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  usageCount: number;
  personaName?: string;
  userDisplayName?: string;
}

export interface UpdateInfo {
  available: boolean;
  ok: boolean;
  mode: "git" | "docker" | "unknown";
  repoRoot: string | null;
  repoUrl: string | null;
  branch: string;
  currentCommit: string | null;
  currentCommitDate: string | null;
  remoteCommit: string | null;
  remoteCommitDate: string | null;
  behind: number;
  ahead: number;
  remoteMessage: string | null;
  message: string;
  guidance: string | null;
  canAutoUpdate: boolean;
}

export interface UpdateStep {
  name: string;
  ok: boolean;
  output: string;
}

export interface UpdateResult {
  ok: boolean;
  mode: "git" | "docker" | "unknown";
  steps: UpdateStep[];
  message: string;
  previousCommit: string | null;
  newCommit: string | null;
  restartRequired: boolean;
  guidance: string | null;
}

export interface DashboardData {
  date: string;
  tokenConsumed: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  cacheHitRate: number;
  imagesGenerated: number;
  messages: number;
  activeBots: number;
  totalBots: number;
  totalPersonas: number;
  perPersona: { personaId: string; name: string; tokens: number; messages: number; images: number }[];
  perBot: { botId: string; name: string; messages: number }[];
  personaConsistency: ConsistencySummary;
}

export type ConsistencyLevel = "error" | "warning" | "info";

export interface ConsistencyIssue {
  code: string;
  level: ConsistencyLevel;
  message: string;
  hint?: string;
}

export interface ConsistencyReport {
  personaId: string;
  score: number;
  errors: number;
  warnings: number;
  issues: ConsistencyIssue[];
}

export interface ConsistencySummary {
  total: number;
  healthy: number;
  withErrors: number;
  withWarnings: number;
  averageScore: number;
  worst: { personaId: string; name: string; score: number; issueCount: number }[];
}

export interface TrendPoint {
  date: string;
  tokens: number;
  images: number;
  messages: number;
  cacheHitRate: number;
}

export interface ConversationOverviewItem {
  personaId: string;
  personaName: string;
  userId: string;
  messageCount: number;
  updatedAt: number;
  lastMessage: string;
  lastRole: string | null;
}

export interface ConversationMessageItem {
  index: number;
  role: string;
  content: string;
  timestamp: number | null;
}

export interface ConversationDetail {
  personaId: string;
  userId: string;
  personaName: string;
  updatedAt: number | null;
  messages: ConversationMessageItem[];
  summary: string;
  summarizedUpto: number;
}

/** 初始化引导：安全基线体检结果。 */
export interface SetupSecurityCheck {
  isProd: boolean;
  passwordIsDefault: boolean;
  jwtSecretIsPlaceholder: boolean;
  encryptionKeyIsPlaceholder: boolean;
  issues: string[];
}

export interface SetupCounts {
  providers: number;
  models: number;
  modelsEnabled: number;
  personas: number;
  bots: number;
}

export type SetupStep = "security" | "provider" | "model" | "persona" | "platform" | "done";

export interface SetupStatus {
  initialized: boolean;
  completedAt: string | null;
  security: SetupSecurityCheck;
  counts: SetupCounts;
  suggestedStep: SetupStep;
}

/** 引导页里的提供商预设（默认 Base URL 由后端给出）。 */
export interface SetupPreset {
  vendor: string;
  label: string;
  apiBase: string;
}
