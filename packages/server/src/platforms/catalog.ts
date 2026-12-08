import type { BotPlatform } from "../types";

/**
 * 机器人平台目录。
 *
 * 前端「Bot 管理」与「初始化引导」都从这份目录动态渲染凭据表单，
 * 后端也只在这里维护平台差异，避免每加一个平台就改一遍 UI。
 */
export interface PlatformFieldDef {
  /** 存储键：appId / clientSecret 落到 bots 表同名列，其余落到加密的 config JSON。 */
  key: string;
  label: string;
  placeholder?: string;
  required?: boolean;
  /** 是否按密码框渲染（密钥类字段）。 */
  secret?: boolean;
  help?: string;
}

export interface PlatformMeta {
  id: BotPlatform;
  label: string;
  short: string;
  /** 连接方式：gateway=WebSocket 网关，polling=长轮询，socket=Socket Mode，webhook=HTTP 回调。 */
  mode: "gateway" | "polling" | "socket" | "webhook";
  description: string;
  docsUrl: string;
  consoleUrl: string;
  fields: PlatformFieldDef[];
  /** Webhook 平台需要用户填写的回调地址模板（{botId} 由前端替换）。 */
  callbackPath?: string;
  /** 接入要点，展示在新建 Bot 的表单下方。 */
  notes: string[];
}

export const PLATFORM_LIST: PlatformMeta[] = [
  {
    id: "qq",
    label: "QQ 机器人",
    short: "QQ",
    mode: "gateway",
    description: "QQ 开放平台官方机器人 API v2，通过 WebSocket 网关收发消息。",
    docsUrl: "https://bot.q.qq.com/wiki/",
    consoleUrl: "https://q.qq.com/",
    fields: [
      { key: "appId", label: "AppID", placeholder: "QQ 开放平台 AppID", required: true },
      { key: "clientSecret", label: "ClientSecret", placeholder: "QQ 开放平台 ClientSecret", required: true, secret: true },
    ],
    notes: ["在 QQ 开放平台创建机器人并完成主体认证。", "无需配置公网回调地址。"],
  },
  {
    id: "telegram",
    label: "Telegram Bot",
    short: "TG",
    mode: "polling",
    description: "Telegram Bot API 长轮询，无需公网 IP 或 HTTPS 证书。",
    docsUrl: "https://core.telegram.org/bots/api",
    consoleUrl: "https://t.me/BotFather",
    fields: [
      {
        key: "clientSecret",
        label: "Bot Token",
        placeholder: "123456789:AAH...",
        required: true,
        secret: true,
        help: "在 Telegram 里找 @BotFather，发送 /newbot 获取。",
      },
    ],
    notes: ["长轮询模式，服务器只要能访问 api.telegram.org 即可。", "群聊中需要 @机器人 或回复机器人才会收到消息。"],
  },
  {
    id: "discord",
    label: "Discord Bot",
    short: "DC",
    mode: "gateway",
    description: "Discord Gateway WebSocket + REST，需要开启 Message Content 特权意图。",
    docsUrl: "https://discord.com/developers/docs/intro",
    consoleUrl: "https://discord.com/developers/applications",
    fields: [
      { key: "clientSecret", label: "Bot Token", placeholder: "Discord Bot Token", required: true, secret: true },
      { key: "appId", label: "Application ID（可选）", placeholder: "用于生成邀请链接", required: false },
    ],
    notes: [
      "在 Discord Developer Portal 创建应用并添加 Bot。",
      "在 Bot 设置里打开 MESSAGE CONTENT INTENT，否则收不到消息正文。",
      "通过 OAuth2 URL Generator 把机器人邀请进服务器。",
    ],
  },
  {
    id: "slack",
    label: "Slack App",
    short: "Slack",
    mode: "socket",
    description: "Slack Socket Mode，无需公网回调地址。",
    docsUrl: "https://api.slack.com/apis/connections/socket",
    consoleUrl: "https://api.slack.com/apps",
    fields: [
      {
        key: "clientSecret",
        label: "Bot User OAuth Token",
        placeholder: "xoxb-...",
        required: true,
        secret: true,
        help: "OAuth & Permissions 页面获取，需 chat:write / files:read 权限。",
      },
      {
        key: "appToken",
        label: "App-Level Token",
        placeholder: "xapp-...",
        required: true,
        secret: true,
        help: "Basic Information → App-Level Tokens 创建，Scope 选 connections:write。",
      },
    ],
    notes: ["开启 Socket Mode。", "订阅 event: message.im / message.channels / message.groups。"],
  },
  {
    id: "feishu",
    label: "飞书 / Lark",
    short: "飞书",
    mode: "webhook",
    description: "飞书开放平台事件订阅（HTTP 回调），支持文本与图片。",
    docsUrl: "https://open.feishu.cn/document/",
    consoleUrl: "https://open.feishu.cn/app",
    callbackPath: "/api/platforms/feishu/{botId}/events",
    fields: [
      { key: "appId", label: "App ID", placeholder: "cli_...", required: true },
      { key: "clientSecret", label: "App Secret", placeholder: "飞书应用 App Secret", required: true, secret: true },
      {
        key: "verificationToken",
        label: "Verification Token（可选）",
        placeholder: "事件订阅的 Verification Token",
        required: false,
        secret: true,
      },
      {
        key: "encryptKey",
        label: "Encrypt Key（可选）",
        placeholder: "事件订阅的 Encrypt Key",
        required: false,
        secret: true,
      },
    ],
    notes: [
      "需要把本服务的回调地址暴露到公网 HTTPS。",
      "在「事件订阅」里填入回调地址，并订阅 im.message.receive_v1。",
      "建议填写 Verification Token；如开启了加密，请同时填写 Encrypt Key。",
    ],
  },
  {
    id: "dingtalk",
    label: "钉钉机器人",
    short: "钉钉",
    mode: "webhook",
    description: "钉钉机器人 HTTP 回调，文本消息通过临时会话 Webhook 回复。",
    docsUrl: "https://open.dingtalk.com/document/",
    consoleUrl: "https://open-dev.dingtalk.com/",
    callbackPath: "/api/platforms/dingtalk/{botId}/events",
    fields: [
      { key: "appId", label: "Client ID（AppKey）", placeholder: "ding...", required: true },
      { key: "clientSecret", label: "Client Secret（AppSecret）", placeholder: "钉钉应用 AppSecret", required: true, secret: true },
      {
        key: "robotCode",
        label: "RobotCode（可选）",
        placeholder: "默认使用 Client ID",
        required: false,
      },
      {
        key: "robotWebhook",
        label: "群机器人 Webhook（可选）",
        placeholder: "https://oapi.dingtalk.com/robot/send?access_token=...",
        required: false,
        secret: true,
        help: "配置后，主动消息在临时会话地址过期时回退到该群机器人。",
      },
    ],
    notes: [
      "在钉钉开放平台创建企业内部机器人。",
      "消息接收地址填写本服务的回调 URL，并选择 HTTP 回调。",
      "单聊回复依赖钉钉下发的 sessionWebhook，有效期约 1.5 小时，过期后需用户再次发消息。",
    ],
  },
];

const BY_ID = new Map(PLATFORM_LIST.map((p) => [p.id, p]));

export function getPlatformMeta(id: string | null | undefined): PlatformMeta {
  return BY_ID.get((id as BotPlatform) ?? "qq") ?? PLATFORM_LIST[0];
}

export function isBotPlatform(value: unknown): value is BotPlatform {
  return typeof value === "string" && BY_ID.has(value as BotPlatform);
}

export interface SplitFieldsResult {
  appId: string;
  clientSecret: string;
  config: Record<string, string>;
}

/** 把前端提交的扁平字段拆成 appId / clientSecret / 附加 config。 */
export function splitPlatformFields(fields: Record<string, unknown> | undefined): SplitFieldsResult {
  const out: SplitFieldsResult = { appId: "", clientSecret: "", config: {} };
  if (!fields) return out;
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    const text = String(value).trim();
    if (!text) continue;
    if (key === "appId") out.appId = text;
    else if (key === "clientSecret") out.clientSecret = text;
    else out.config[key] = text;
  }
  return out;
}

/** Telegram Bot Token 形如 `123456:AA...`，第一段就是 bot id，可作为 AppID 展示。 */
export function deriveAppId(platform: BotPlatform, appId: string, clientSecret: string): string {
  if (appId) return appId;
  if (platform === "telegram" && clientSecret.includes(":")) return clientSecret.split(":")[0];
  return "";
}
