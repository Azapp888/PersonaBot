import type { Bot, BotPlatform, PlatformEvent, PlatformTarget } from "../types";

export type PlatformState = "connecting" | "connected" | "reconnecting" | "stopped" | "error";

export interface PlatformStatus {
  botId: string;
  state: PlatformState;
  lastError?: string;
  connectedAt?: number;
}

export type PlatformEventHandler = (bot: Bot, event: PlatformEvent) => void;

export interface SendOptions {
  /** 被动回复的原消息 id（QQ / 飞书 / Telegram 使用）。 */
  replyTo?: string;
  /** QQ 被动回复序号。 */
  seq?: number;
}

export interface OutboundImage {
  url?: string;
  base64?: string;
}

/**
 * 平台适配器统一接口。
 *
 * 入站：适配器把各平台事件归一化为 PlatformEvent 后回调 onEvent；
 * 出站：消息管道只通过 sendText / sendImage 发送，不再感知具体平台。
 */
export interface PlatformAdapter {
  readonly platform: BotPlatform;
  start(): Promise<void>;
  stop(): void;
  readonly status: PlatformStatus;
  sendText(target: PlatformTarget, text: string, options?: SendOptions): Promise<void>;
  sendImage(target: PlatformTarget, image: OutboundImage, options?: SendOptions): Promise<void>;
  /** Webhook 平台实现：处理平台回调，返回响应体。 */
  handleWebhook?(body: unknown, headers: Record<string, string | string[] | undefined>): Promise<unknown>;
}
