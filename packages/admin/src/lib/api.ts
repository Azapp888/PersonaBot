import type {
  ApiKey,
  AppSettings,
  AppUser,
  Bot,
  BudgetStatus,
  ConsistencyReport,
  ConversationDetail,
  ConversationOverviewItem,
  DashboardData,
  DiscoveredModel,
  EventLogFilterParams,
  LogFilterParams,
  LogPage,
  Memory,
  MemoryTimeline,
  ModelRecord,
  Persona,
  PersonaSchedule,
  PlatformMeta,
  ProactiveRunResult,
  ProactivePlansResponse,
  ProviderGroup,
  RegionInfo,
  ResolvedMirror,
  UpdateProgressEvent,
  ScheduleSegment,
  SearchPreset,
  SearchProviderRecord,
  SetupPreset,
  SetupStatus,
  Skill,
  SystemLogPage,
  SystemTime,
  TrendPoint,
  UpdateInfo,
  UpdateResult,
  WebSearchResult,
} from "./types";

/**
 * 【超时检查表】客户端超时 > max(服务端预算)：普通 20s，任何会触发 provider.chat 或 git/子进程的端点必须 requestLong。
 *
 * 新增端点先回答一个问题：服务端这一步最坏要多久？超过 20s 就必须走 requestLong，
 * 否则客户端会先断——用户看到「失败」而服务端还在继续跑（假失败 + 重复点击 + 结果丢失）。
 * 已验证的服务端预算：updater 的 install 300s 与 build 300s 是**串行**的（`updater/service.ts:390,400`），
 * 最坏 300 + 300 = 600s（applyUpdate ⇒ 长任务上界 660s）、git fetch ~60s（checkUpdate）、
 * 单轮 provider.chat 可达 120s（simulate / simulateStream 之后的落库、runProactive、runDaily、
 * personaConsistency、triggerMemory、importMemory、applyMemoryTemplate、testModel、scanVision、syncSkills）。
 */

export type SimulateStreamEvent =
  | { type: "delta"; text: string; delta: string; ttftMs?: number }
  | { type: "first-bubble"; text: string; atMs: number }
  | { type: "done"; reply: string }
  | { type: "stop"; reason: string };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** 下载导出文件（两个导出端点共用；不再各自复制一遍，也不能绕开 401 处理）。 */
async function downloadFile(url: string, filename: string, signal?: AbortSignal): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, { credentials: "include", signal: withTimeout(signal) });
  } catch (err) {
    throw toApiError(err, REQUEST_TIMEOUT_MS, signal);
  }
  if (res.status === 401) {
    notifyUnauthorized();
    throw new ApiError(401, "未登录或会话已过期");
  }
  if (!res.ok) throw new ApiError(res.status, "导出失败");
  let blob: Blob;
  try {
    blob = await res.blob();
  } catch (err) {
    // 头部已到、body 阶段断流/超时：同样要给出可读错误，而不是原生 TypeError
    throw toApiError(err, REQUEST_TIMEOUT_MS, signal);
  }
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(objectUrl);
}

function toQuery(params: object): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
  }
  return qs.toString();
}

/** 统一请求超时：避免后端不可达时页面永远停在 loading。 */
const REQUEST_TIMEOUT_MS = 20000;

/**
 * 长任务上界。不变量：客户端超时 > max(服务端预算)。
 * 服务端 updater 的 install 300s 与 build 300s 是**串行**执行的（`updater/service.ts:390,400`），
 * 最坏路径 300 + 300 = 600s，故上界取 660s（留 60s 余量）；
 * 曾经取 6 分钟，算术上盖不住 600s —— build 阶段会被客户端先掐断，而服务端仍在跑甚至重启。
 * 不设成「永不超时」是因为断网时无法回收的请求会把页面永久挂住。
 */
const LONG_REQUEST_TIMEOUT_MS = 11 * 60 * 1000;

/** 超时文案：请求超时（20s），请检查网络或稍后重试（长任务按实际上界换算）。 */
function timeoutMessage(timeoutMs: number): string {
  if (timeoutMs <= 0) return "请求超时，请检查网络或稍后重试";
  return `请求超时（${Math.round(timeoutMs / 1000)}s），请检查网络或稍后重试`;
}

/** 流式读取阶段的异常：调用方取消原样抛出，其余（连接中断/解码失败）统一成可读错误。 */
function toStreamError(err: unknown, external?: AbortSignal): Error {
  if (external?.aborted) return err as Error;
  return new ApiError(0, "连接中断，请重试");
}

/**
 * 把 fetch 抛出的底层错误翻译成可读 ApiError，文案只描述现象，不带 host / 堆栈。
 * - 调用方自己的 signal 被取消：原样抛出，保留 isAbortError 语义（页面主动取消不该弹 toast）。
 * - AbortError / TimeoutError 且非调用方取消：命中内部超时。
 * - TypeError：连不上（服务未启动 / DNS / 离线）。
 */
function toApiError(err: unknown, timeoutMs: number, external?: AbortSignal): Error {
  if (external?.aborted) return err as Error;
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "AbortError" || name === "TimeoutError") return new ApiError(0, timeoutMessage(timeoutMs));
  if (err instanceof TypeError) return new ApiError(0, "无法连接服务器，请确认服务已启动");
  return err as Error;
}

/** 会话失效时统一通知（AuthProvider 监听后清空用户名并回到登录页）。 */
function notifyUnauthorized(): void {
  window.dispatchEvent(new Event("pb:unauthorized"));
}

/** 浏览器是否支持 AbortSignal.timeout（Safari <17.4 / Chrome <116 / Firefox <124 不支持）。 */
function supportsAbortTimeout(): boolean {
  const ctor = globalThis.AbortSignal as (typeof AbortSignal & { timeout?: unknown }) | undefined;
  return typeof ctor === "function" && typeof ctor.timeout === "function";
}

let warnedNoAbortTimeout = false;

/**
 * 把调用方的取消信号与超时信号合并（任一方触发都会中断请求）。
 *
 * - `timeoutMs <= 0` 表示不设客户端超时（逃生口，当前无调用方；长任务用 LONG_REQUEST_TIMEOUT_MS）。
 * - 浏览器缺少 `AbortSignal.timeout`/`any` 时只降级为「仅外部 signal」，绝不抛错：
 *   在 fetch 之前抛 TypeError 会让登录都点不动（自托管产品不能假定浏览器版本）。
 */
function withTimeout(signal?: AbortSignal, timeoutMs: number = REQUEST_TIMEOUT_MS): AbortSignal | undefined {
  if (timeoutMs <= 0) return signal;
  if (!supportsAbortTimeout()) {
    if (!warnedNoAbortTimeout) {
      warnedNoAbortTimeout = true;
      console.warn("[personabot] 当前浏览器不支持 AbortSignal.timeout，已关闭请求超时（功能不受影响）");
    }
    return signal;
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  const anySignal = (AbortSignal as typeof AbortSignal & { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anySignal === "function") return anySignal.call(AbortSignal, [signal, timeout]);
  // 没有 AbortSignal.any：桥接到一个 controller，任一方 abort 都中断
  const reasonOf = (sig: AbortSignal) => (sig as AbortSignal & { reason?: unknown }).reason;
  const controller = new AbortController();
  const abort = (reason?: unknown) => controller.abort(reason);
  if (signal.aborted) abort(reasonOf(signal));
  else signal.addEventListener("abort", () => abort(reasonOf(signal)), { once: true });
  timeout.addEventListener("abort", () => abort(), { once: true });
  return controller.signal;
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<T> {
  // 只使用 httpOnly cookie 会话：JWT 不再写入 localStorage，避免任意 XSS 直接取走整串凭据。
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      credentials: "include",
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: withTimeout(signal, timeoutMs),
    });
  } catch (err) {
    // 超时 / 连不上不再以 "Failed to fetch" 冒到 UI；调用方取消则原样抛出
    throw toApiError(err, timeoutMs, signal);
  }

  if (res.status === 401) {
    notifyUnauthorized();
    throw new ApiError(401, "未登录或会话已过期");
  }

  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    // 响应头已到、body 阶段超时/断流：abort 会在这里以 AbortError 冒出，统一映射
    throw toApiError(err, timeoutMs, signal);
  }
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // 网关/代理可能返回 HTML 错误页，避免把 SyntaxError 直接抛给用户
    if (!res.ok) throw new ApiError(res.status, `请求失败 (${res.status})`);
    throw new ApiError(res.status, "响应不是有效的 JSON");
  }
  if (!res.ok) {
    throw new ApiError(res.status, data?.message || data?.error || `请求失败 (${res.status})`);
  }
  return data as T;
}

/**
 * 长任务专用：用宽松上界（LONG_REQUEST_TIMEOUT_MS = 660s > 服务端最坏 600s）而不是「永不超时」。
 * 更新（服务端 install / build 各 300s 预算）、读图扫描、AI 生成与总结、GitHub 同步
 * 都远超 20s，客户端提前 abort 只会让用户看到「失败」而服务端还在继续跑；
 * 但彻底不设超时又会在断网时把请求永久挂住，故取「覆盖服务端预算 + 余量」的上界。
 */
function requestLong<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return request<T>(method, path, body, signal, LONG_REQUEST_TIMEOUT_MS);
}

export const api = {
  // auth
  // 凭据只在 httpOnly cookie 里：服务端登录响应只回 username，前端不接触 token。
  login: (username: string, password: string) =>
    request<{ username: string }>("POST", "/api/auth/login", { username, password }),
  logout: () => request<{ ok: boolean }>("POST", "/api/auth/logout"),
  me: () => request<{ username: string }>("GET", "/api/auth/me"),

  // 初始化引导（安装完成后直接进入）
  setupProbe: () => request<{ initialized: boolean }>("GET", "/api/setup/probe"),
  setupStatus: () => request<SetupStatus>("GET", "/api/setup/status"),
  setupPresets: () => request<{ items: SetupPreset[] }>("GET", "/api/setup/presets"),
  beginSetup: () => request<SetupStatus>("POST", "/api/setup/begin"),
  completeSetup: () => request<SetupStatus>("POST", "/api/setup/complete"),
  restartSetup: () => request<SetupStatus>("POST", "/api/setup/restart"),

  // dashboard / stats
  dashboard: () => request<DashboardData>("GET", "/api/stats/dashboard"),
  budget: () => request<BudgetStatus>("GET", "/api/stats/budget"),
  trends: (days = 14) => request<TrendPoint[]>("GET", `/api/stats/trends?${toQuery({ days })}`),
  personaTrends: (id: string, days = 14) =>
    request<TrendPoint[]>("GET", `/api/stats/persona/${encodeURIComponent(id)}?${toQuery({ days })}`),
  recentMessages: (limit = 50) => request<any[]>("GET", `/api/stats/messages?${toQuery({ limit })}`),

  // logs
  logs: (params: LogFilterParams & { limit?: number; offset?: number }) =>
    request<LogPage>("GET", `/api/logs?${toQuery(params)}`),
  exportLogs: (format: "json" | "md", params: LogFilterParams) =>
    downloadFile(`/api/logs/export?${toQuery({ ...params, format })}`, `personabot-logs.${format}`),
  logUsers: (personaId?: string) =>
    request<{ users: string[] }>("GET", `/api/logs/users?${toQuery({ personaId })}`),
  eventLogs: (params: EventLogFilterParams & { limit?: number; offset?: number }) =>
    request<SystemLogPage>("GET", `/api/logs/events?${toQuery(params)}`),
  exportEventLogs: (format: "json" | "md", params: EventLogFilterParams) =>
    downloadFile(`/api/logs/events/export?${toQuery({ ...params, format })}`, `personabot-events.${format}`),

  // conversations
  conversations: (params: { personaId?: string; userId?: string } = {}) =>
    request<{ items: ConversationOverviewItem[]; total: number }>("GET", `/api/conversations?${toQuery(params)}`),
  /** 服务端 B-04 起每条消息带 fingerprint（删除时必须原样回传）。types.ts 由另一会话维护，这里就地补类型。 */
  conversationDetail: (personaId: string, userId: string) =>
    request<ConversationDetail & { messages: (ConversationDetail["messages"][number] & { fingerprint?: string })[] }>(
      "GET",
      `/api/conversations/detail?${toQuery({ personaId, userId })}`,
    ),
  // B-04：删除必须带 expectFingerprint（取自 detail 的 fingerprint），缺失 400 / 不匹配 409。
  deleteConversationMessage: (
    personaId: string,
    userId: string,
    index: number,
    expectFingerprint: string,
    purgeMemories = false,
  ) =>
    request<{ ok: boolean; removed: number; invalidated: number; memoriesRemoved: number }>(
      "DELETE",
      "/api/conversations/message",
      { personaId, userId, index, expectFingerprint, purgeMemories },
    ),
  deleteConversationFrom: (
    personaId: string,
    userId: string,
    index: number,
    expectFingerprint: string,
    purgeMemories = false,
  ) =>
    request<{ ok: boolean; removed: number; invalidated: number; memoriesRemoved: number }>(
      "DELETE",
      "/api/conversations/from",
      { personaId, userId, index, expectFingerprint, purgeMemories },
    ),
  resetConversation: (personaId: string, userId: string, purgeMemories = false) =>
    request<{ ok: boolean; removed: number; invalidated: number; memoriesRemoved: number }>(
      "POST",
      "/api/conversations/reset",
      { personaId, userId, purgeMemories },
    ),

  // bots
  bots: () => request<Bot[]>("GET", "/api/bots"),
  botStatus: () => request<Bot[]>("GET", "/api/bots/status"),
  botPlatforms: () => request<{ items: PlatformMeta[] }>("GET", "/api/bots/platforms"),
  createBot: (data: any) => request<Bot>("POST", "/api/bots", data),
  updateBot: (id: string, data: any) => request<Bot>("PUT", `/api/bots/${encodeURIComponent(id)}`, data),
  toggleBot: (id: string) => request<Bot>("POST", `/api/bots/${encodeURIComponent(id)}/toggle`),
  restartBot: (id: string) => request<{ ok: boolean }>("POST", `/api/bots/${encodeURIComponent(id)}/restart`),
  deleteBot: (id: string) => request<{ ok: boolean }>("DELETE", `/api/bots/${encodeURIComponent(id)}`),

  // search providers
  searchProviders: () => request<{ presets: SearchPreset[]; providers: SearchProviderRecord[] }>("GET", "/api/search/providers"),
  createSearchProvider: (data: { vendor: string; apiKey?: string; apiBase?: string; model?: string; enabled?: boolean }) =>
    request<SearchProviderRecord>("POST", "/api/search/providers", data),
  updateSearchProvider: (id: string, data: { apiKey?: string; apiBase?: string | null; model?: string | null; enabled?: boolean }) =>
    request<SearchProviderRecord>("PUT", `/api/search/providers/${encodeURIComponent(id)}`, data),
  deleteSearchProvider: (id: string) => request<{ ok: boolean }>("DELETE", `/api/search/providers/${encodeURIComponent(id)}`),
  testSearchProvider: (id: string, query?: string) =>
    request<{ ok: boolean; results?: WebSearchResult[]; message?: string }>(
      "POST",
      `/api/search/providers/${encodeURIComponent(id)}/test`,
      { query },
    ),

  // personas
  personas: () => request<Persona[]>("GET", "/api/personas"),
  createPersona: (data: Partial<Persona>) => request<Persona>("POST", "/api/personas", data),
  updatePersona: (id: string, data: Partial<Persona>) =>
    request<Persona>("PUT", `/api/personas/${encodeURIComponent(id)}`, data),
  deletePersona: (id: string) => request<{ ok: boolean }>("DELETE", `/api/personas/${encodeURIComponent(id)}`),
  // 服务端会调 provider.chat 做一次一致性评分，属检查表里的长任务
  personaConsistency: (id: string) =>
    requestLong<ConsistencyReport>("GET", `/api/personas/${encodeURIComponent(id)}/consistency`),
  simulate: (id: string, userId: string, message: string) =>
    requestLong<{ reply: string; usage: any; painting?: any }>("POST", `/api/personas/${encodeURIComponent(id)}/simulate`, {
      userId,
      message,
    }),
  simulateStream: async (
    id: string,
    userId: string,
    message: string,
    onEvent: (event: SimulateStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    let res: Response;
    try {
      res = await fetch(`/api/personas/${encodeURIComponent(id)}/simulate/stream`, {
        method: "POST",
        headers,
        credentials: "include",
        // dryRun: 模拟对话不写会话 / 统计 / 记忆，避免污染真实数据
        body: JSON.stringify({ userId, message, dryRun: true }),
        signal,
      });
    } catch (err) {
      // 流式没有客户端超时，这里只映射断网；调用方取消原样抛出，保留 isAbortError
      throw toApiError(err, 0, signal);
    }
    if (res.status === 401) {
      // 第三个 fetch 出口：会话过期时也必须走统一登出，否则页面会一直停在 401 上重复失败。
      notifyUnauthorized();
      throw new ApiError(401, "未登录或会话已过期");
    }
    if (!res.ok || !res.body) {
      throw new ApiError(res.status, `流式请求失败 (${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (err) {
        // 流读到一半断开（服务重启 / 代理超时 / 用户取消）——取消原样抛，其余统一可读
        throw toStreamError(err, signal);
      }
      const { done, value } = chunk;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const line = block.split("\n").find((l) => l.startsWith("data:"));
        if (line) {
          const payload = line.slice(5).trim();
          if (payload) {
            try {
              onEvent(JSON.parse(payload) as SimulateStreamEvent);
            } catch {
              // 忽略无法解析的心跳/空块
            }
          }
        }
        index = buffer.indexOf("\n\n");
      }
    }
  },
  personaSchedule: (id: string, date?: string) => {
    const qs = toQuery({ date });
    return request<PersonaSchedule>(
      "GET",
      `/api/personas/${encodeURIComponent(id)}/schedule${qs ? `?${qs}` : ""}`,
    );
  },
  generatePersonaSchedule: (id: string, date?: string) =>
    requestLong<PersonaSchedule>("POST", `/api/personas/${encodeURIComponent(id)}/schedule/generate`, { date }),
  updatePersonaSchedule: (id: string, date: string, segments: ScheduleSegment[]) =>
    request<PersonaSchedule>("PUT", `/api/personas/${encodeURIComponent(id)}/schedule`, { date, segments }),

  // models
  models: () => request<ModelRecord[]>("GET", "/api/models"),
  providerGroups: () => request<{ groups: ProviderGroup[]; total: number }>("GET", "/api/models/providers"),
  metadataStatus: () => request<{ ready: boolean; models: number; source: string }>("GET", "/api/models/metadata-status"),
  refreshMetadata: () => requestLong<{ ok: boolean; ready: boolean; models: number }>("POST", "/api/models/metadata-refresh", {}),
  createModel: (data: any) => request<ModelRecord>("POST", "/api/models", data),
  createProvider: (data: {
    provider: string;
    apiBase?: string;
    apiKey?: string;
    temperature?: number;
    maxTokens?: number;
    supportsVision?: boolean;
    headers?: Record<string, string>;
    models?: { modelId: string; name?: string; supportsVision?: boolean }[];
  }) => request<{ ok: boolean; groupKey: string; created: ModelRecord[]; skipped: string[] }>("POST", "/api/models/providers", data),
  updateProvider: (data: {
    groupKey?: string;
    providerId?: string;
    provider?: string;
    apiBase?: string | null;
    apiKey?: string;
    headers?: Record<string, string>;
    addModels?: { modelId: string; name?: string; supportsVision?: boolean }[];
    removeModelIds?: string[];
  }) => request<{ ok: boolean; providerId?: string; updated: ModelRecord[]; added: ModelRecord[]; removed: number }>("PUT", "/api/models/providers", data),
  deleteProvider: (data: { groupKey?: string; providerId?: string; provider?: string; apiBase?: string | null }) =>
    request<{ ok: boolean; removed: number }>("DELETE", "/api/models/providers", data),
  discoverProvider: (data: { provider: string; apiKey?: string; apiBase?: string; headers?: Record<string, string> }) =>
    request<{ ok: boolean; models: DiscoveredModel[]; reusedKey?: boolean }>("POST", "/api/models/providers/discover", data),
  createModelsBatch: (data: {
    provider: string;
    models: { modelId: string; name?: string }[];
    apiKey?: string;
    apiBase?: string;
    temperature?: number;
    maxTokens?: number;
    enabled?: boolean;
    supportsVision?: boolean;
    headers?: Record<string, string>;
  }) => request<{ ok: boolean; created: ModelRecord[]; skipped: string[]; reusedKey?: boolean }>("POST", "/api/models/batch", data),
  updateModel: (id: string, data: any) => request<ModelRecord>("PUT", `/api/models/${encodeURIComponent(id)}`, data),
  deleteModel: (id: string) => request<{ ok: boolean }>("DELETE", `/api/models/${encodeURIComponent(id)}`),
  testModel: (id: string) =>
    requestLong<{ ok: boolean; reply?: string; message?: string }>("POST", `/api/models/${encodeURIComponent(id)}/test`),
  discoverModels: (data: { provider: string; apiKey?: string; apiBase?: string; headers?: Record<string, string> }) =>
    requestLong<{ ok: boolean; models: DiscoveredModel[]; reusedKey?: boolean }>("POST", "/api/models/discover", data),
  discoverModelById: (id: string, data: { provider?: string; apiKey?: string; apiBase?: string; headers?: Record<string, string> }) =>
    requestLong<{ ok: boolean; models: DiscoveredModel[]; reusedKey?: boolean }>(
      "POST",
      `/api/models/${encodeURIComponent(id)}/discover`,
      data,
    ),
  scanVision: (data?: { onlyEnabled?: boolean; probe?: boolean; persist?: boolean; fresh?: boolean }) =>
    requestLong<{
      ok: boolean;
      total: number;
      probed: number;
      updated: number;
      unknown: number;
      items: {
        id: string;
        name: string;
        provider: string;
        modelId: string;
        previous: boolean;
        detected: boolean | null;
        changed: boolean;
        source: string;
        reason?: string;
        error?: string;
      }[];
    }>("POST", "/api/models/vision-scan", data ?? {}),

  // memories
  memories: (personaId: string, userId?: string) =>
    request<Memory[]>("GET", `/api/memories?${toQuery({ personaId, userId })}`),
  memoryUsers: (personaId: string) => request<string[]>("GET", `/api/memories/users?${toQuery({ personaId })}`),
  memoryTimeline: (params: {
    personaId: string;
    userId?: string;
    type?: string;
    kind?: string;
    origin?: string;
    minImportance?: number;
    pinned?: boolean;
    days?: number;
    limit?: number;
  }) => request<MemoryTimeline>("GET", `/api/memories/timeline?${toQuery(params)}`),
  triggerMemory: (personaId: string, userId: string, type: string) =>
    requestLong<{ ok: boolean; content?: string; message?: string }>("POST", "/api/memories/trigger", { personaId, userId, type }),
  updateMemory: (id: string, content: string) =>
    request<{ ok: boolean }>("PUT", `/api/memories/${encodeURIComponent(id)}`, { content }),
  updateMemoryMeta: (id: string, patch: { content?: string; importance?: number; pinned?: boolean; kind?: string }) =>
    request<{ ok: boolean }>("PUT", `/api/memories/${encodeURIComponent(id)}`, patch),
  deleteMemory: (id: string) => request<{ ok: boolean }>("DELETE", `/api/memories/${encodeURIComponent(id)}`),
  memoryFiles: (personaId: string, userId: string) =>
    request<string[]>("GET", `/api/memories/files?${toQuery({ personaId, userId })}`),
  memoryFile: (personaId: string, userId: string, name: string) =>
    request<{ name: string; content: string; userEdited: boolean; appendEnabled: boolean }>(
      "GET",
      `/api/memories/file?${toQuery({ personaId, userId, name })}`,
    ),
  saveMemoryFile: (personaId: string, userId: string, name: string, content: string) =>
    request<{ ok: boolean; name: string; userEdited: boolean }>("PUT", "/api/memories/file", {
      personaId,
      userId,
      name,
      content,
    }),
  resetMemoryFile: (personaId: string, userId: string, name: string) =>
    request<{ ok: boolean; name: string; content: string; userEdited: boolean }>("POST", "/api/memories/file/reset", {
      personaId,
      userId,
      name,
    }),
  setMemoryFileAppend: (personaId: string, userId: string, name: string, enabled: boolean) =>
    request<{ ok: boolean; name: string; appendEnabled: boolean }>("PUT", "/api/memories/file/append", {
      personaId,
      userId,
      name,
      enabled,
    }),
  importMemory: (personaId: string, userId: string, filename: string, content: string) =>
    requestLong<{ ok: boolean; created: number; entries: { sourceDate: string; content: string }[]; message?: string }>(
      "POST",
      "/api/memories/import",
      { personaId, userId, filename, content },
    ),
  memoryTemplate: () => request<{ name: string; template: string; sections?: string[] }>("GET", "/api/memories/template"),
  applyMemoryTemplate: (personaId: string, userId: string, preview = true) =>
    requestLong<{ ok: boolean; name: string; content: string; preview: boolean; sources: string[] }>(
      "POST",
      "/api/memories/template/apply",
      { personaId, userId, preview },
    ),
  // 记忆 + 用户画像模板：AI 主写、用户改动保留，实时更新
  profileTemplate: () =>
    request<{ name: string; template: string; sections: string[] }>("GET", "/api/memories/profile-template"),
  applyProfileTemplate: (personaId: string, userId: string, preview = true) =>
    requestLong<{ ok: boolean; name: string; content: string; preview: boolean; wrote: boolean; reason?: string }>(
      "POST",
      "/api/memories/profile-template/apply",
      { personaId, userId, preview },
    ),

  // settings
  settings: () => request<AppSettings>("GET", "/api/settings"),
  updateSettings: (data: Partial<AppSettings>) => request<AppSettings>("PUT", "/api/settings", data),

  // open api（外部应用接入）
  appUsers: () => request<AppUser[]>("GET", "/api/app-users"),
  createAppUser: (data: { externalId: string; displayName?: string; note?: string; enabled?: boolean }) =>
    request<AppUser>("POST", "/api/app-users", data),
  updateAppUser: (id: string, data: { displayName?: string; note?: string; enabled?: boolean }) =>
    request<AppUser>("PUT", `/api/app-users/${encodeURIComponent(id)}`, data),
  deleteAppUser: (id: string) => request<{ ok: boolean }>("DELETE", `/api/app-users/${encodeURIComponent(id)}`),
  apiKeys: () => request<ApiKey[]>("GET", "/api/api-keys"),
  createApiKey: (data: { name: string; personaId: string; userId: string; enabled?: boolean }) =>
    request<{ key: ApiKey; plaintext: string }>("POST", "/api/api-keys", data),
  updateApiKey: (id: string, data: { name?: string; personaId?: string; userId?: string; enabled?: boolean }) =>
    request<ApiKey>("PUT", `/api/api-keys/${encodeURIComponent(id)}`, data),
  deleteApiKey: (id: string) => request<{ ok: boolean }>("DELETE", `/api/api-keys/${encodeURIComponent(id)}`),
  systemInfo: () => request<any>("GET", "/api/system/info"),
  systemTime: () => request<SystemTime>("GET", "/api/system/time"),

  // skills
  skills: () => request<Skill[]>("GET", "/api/skills"),
  createSkill: (data: Partial<Skill>) => request<Skill>("POST", "/api/skills", data),
  updateSkill: (id: string, data: Partial<Skill>) =>
    request<Skill>("PUT", `/api/skills/${encodeURIComponent(id)}`, data),
  deleteSkill: (id: string) => request<{ ok: boolean }>("DELETE", `/api/skills/${encodeURIComponent(id)}`),
  syncSkills: (repoUrl?: string, token?: string) =>
    requestLong<{ updated: number; errors: string[] }>("POST", "/api/skills/sync", { repoUrl, token }),

  // system actions
  // 两者都会逐用户触发 provider.chat（单轮可达 120s），属检查表里的长任务
  runProactive: () => requestLong<ProactiveRunResult>("POST", "/api/system/proactive/run"),
  runDaily: () => requestLong<ProactiveRunResult>("POST", "/api/system/daily/run"),
  // 主动消息规划：读取当前排期 / 手动重排 / 清空
  proactivePlans: () => request<ProactivePlansResponse>("GET", "/api/system/proactive/plans"),
  replanProactive: (data: { personaId?: string; userId?: string; force?: boolean } = {}) =>
    requestLong<{ ok: boolean; planned?: number; skipped?: number; details?: unknown[]; reason?: string }>(
      "POST",
      "/api/system/proactive/plan",
      data,
    ),
  resetProactivePlans: (data: { personaId?: string; userId?: string } = {}) =>
    request<{ ok: boolean; removed: number }>("POST", "/api/system/proactive/reset", data),
  refreshTokens: () => request<{ ok: boolean }>("POST", "/api/system/tokens/refresh"),
  reloadBots: () => request<{ ok: boolean }>("POST", "/api/system/bots/reload"),
  // git fetch 服务端预算 ~60s，20s 客户端超时会必先断
  checkUpdate: () => requestLong<UpdateInfo>("GET", "/api/system/update/check"),
  // 服务端会串行跑 pnpm install(300s) + build(600s)，故用 660s 的长任务上界。
  applyUpdate: () => requestLong<UpdateResult>("POST", "/api/system/update/apply"),
  // 地域与镜像：决定这次从 AtomGit 还是 GitHub 更新
  updateRegion: (force = false) =>
    request<{ region: RegionInfo; mirror: ResolvedMirror }>("GET", `/api/system/update/region${force ? "?force=1" : ""}`),
  /**
   * 一键更新（流式进度）：服务端用 SSE 推送每一步进度，构建成功后自动重启。
   * 这里与 simulateStream 一样手工解析 SSE，事件结构见 UpdateProgressEvent。
   */
  updateStream: async (
    onEvent: (event: UpdateProgressEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> => {
    let res: Response;
    try {
      res = await fetch("/api/system/update/stream", { method: "GET", credentials: "include", signal });
    } catch (err) {
      throw toApiError(err, 0, signal);
    }
    if (res.status === 401) {
      notifyUnauthorized();
      throw new ApiError(401, "未登录或会话已过期");
    }
    if (!res.ok || !res.body) throw new ApiError(res.status, `更新请求失败 (${res.status})`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (err) {
        // 更新成功时服务端重启会断开连接：这不是错误，交给调用方的重连逻辑判断
        throw toStreamError(err, signal);
      }
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        for (const line of block.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          try {
            onEvent(JSON.parse(payload) as UpdateProgressEvent);
          } catch {
            // 忽略心跳/空块
          }
        }
        index = buffer.indexOf("\n\n");
      }
    }
  },
};
