import WebSocket from "ws";
import type { Bot, PlatformAttachment, PlatformTarget } from "../../types";
import { botRepo } from "../../db/repos/bots";
import { fetchWithTimeout } from "../../utils/http";
import { logger } from "../../logger";
import { splitMessage, sleep } from "../util";
import type {
  OutboundImage,
  PlatformAdapter,
  PlatformEventHandler,
  PlatformState,
  PlatformStatus,
  SendOptions,
} from "../types";

const API_BASE = "https://slack.com/api";

/**
 * Slack 适配器：Socket Mode（WebSocket）收消息，Web API 发消息。
 * 需要 Bot User OAuth Token（xoxb-）与 App-Level Token（xapp-，connections:write）。
 */
export class SlackAdapter implements PlatformAdapter {
  readonly platform = "slack";
  private state: PlatformState = "stopped";
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private running = false;
  private attempts = 0;
  private botUserId: string | null = null;
  private connectedAt?: number;

  constructor(
    private readonly bot: Bot,
    private readonly onEvent: PlatformEventHandler,
    private readonly onStatus?: (status: PlatformStatus) => void,
  ) {}

  get status(): PlatformStatus {
    return { botId: this.bot.id, state: this.state, connectedAt: this.connectedAt };
  }

  private get token(): string {
    return botRepo.decryptedSecret(this.bot);
  }

  private get appToken(): string {
    return this.bot.config.appToken ?? "";
  }

  private setState(state: PlatformState, lastError?: string): void {
    this.state = state;
    if (state === "connected") this.connectedAt = Date.now();
    this.onStatus?.({ botId: this.bot.id, state, lastError, connectedAt: this.connectedAt });
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.connect();
  }

  stop(): void {
    this.running = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    this.setState("stopped");
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    this.setState("reconnecting");
    this.attempts += 1;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.attempts, 5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private async connect(): Promise<void> {
    if (!this.running) return;
    try {
      this.setState("connecting");
      if (!this.appToken) throw new Error("缺少 Slack App-Level Token（xapp-）");
      const auth = await this.call("auth.test", {});
      this.botUserId = auth.user_id ?? null;

      const res = await fetchWithTimeout(`${API_BASE}/apps.connections.open`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.appToken}` },
        timeoutMs: 15000,
      });
      const conn: any = await res.json().catch(() => null);
      if (!res.ok || !conn?.ok || !conn.url) {
        throw new Error(`Slack Socket Mode 连接失败：${conn?.error ?? res.status}`);
      }

      const ws = new WebSocket(conn.url);
      this.ws = ws;
      ws.on("message", (raw) => this.handleMessage(raw.toString()));
      ws.on("close", () => {
        logger.warn({ botId: this.bot.id }, "slack socket closed");
        if (this.running) this.scheduleReconnect();
      });
      ws.on("error", (err) => {
        logger.error({ botId: this.bot.id, err: err.message }, "slack socket error");
        this.setState("error", err.message);
      });
    } catch (err) {
      this.setState("error", (err as Error).message);
      this.scheduleReconnect();
    }
  }

  private handleMessage(raw: string): void {
    let payload: any;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }
    if (payload.type === "hello") {
      this.attempts = 0;
      this.setState("connected");
      return;
    }
    if (payload.type === "disconnect") {
      this.ws?.close();
      return;
    }
    if (payload.envelope_id) {
      // 必须先 ACK，否则 Slack 会重投事件
      try {
        this.ws?.send(JSON.stringify({ envelope_id: payload.envelope_id }));
      } catch {
        /* ignore */
      }
    }
    if (payload.type === "events_api" && payload.payload?.event) {
      void this.handleEvent(payload.payload.event).catch((err) =>
        logger.warn({ botId: this.bot.id, err: (err as Error).message }, "slack event handling failed"),
      );
    }
  }

  private async handleEvent(event: any): Promise<void> {
    if (!event || event.type !== "message") return;
    if (event.bot_id || event.user === this.botUserId) return;
    if (event.subtype && event.subtype !== "file_share") return;

    const content: string = typeof event.text === "string" ? event.text : "";
    const isDm = event.channel_type === "im";
    // 频道/群组里仅在 @机器人 时响应；私聊始终响应。
    if (!isDm && this.botUserId && !content.includes(`<@${this.botUserId}>`)) return;
    const attachments: PlatformAttachment[] = [];
    const imageUrls: string[] = [];
    if (Array.isArray(event.files)) {
      for (const file of event.files) {
        const url = file.url_private_download ?? file.url_private;
        if (!url) continue;
        attachments.push({
          url,
          filename: file.name,
          contentType: file.mimetype,
          size: file.size,
          headers: { Authorization: `Bearer ${this.token}` },
        });
        if (typeof file.mimetype === "string" && file.mimetype.startsWith("image/")) imageUrls.push(url);
      }
    }
    if (!content.trim() && attachments.length === 0) return;

    const target: PlatformTarget = {
      kind: isDm ? "c2c" : "group",
      channelId: event.channel,
      userId: event.user,
      groupId: isDm ? undefined : event.channel,
    };

    this.onEvent(this.bot, {
      id: event.client_msg_id ?? event.ts,
      type: isDm ? "c2c" : "group",
      content: stripMentions(content).trim(),
      authorId: event.user ?? event.bot_id ?? "unknown",
      authorName: event.username ?? undefined,
      msgId: event.ts,
      groupOpenid: isDm ? undefined : event.channel,
      channelId: event.channel,
      timestamp: event.ts ? Math.round(Number(event.ts) * 1000) : Date.now(),
      attachments: attachments.length ? attachments : undefined,
      imageUrls: imageUrls.length ? imageUrls : undefined,
      target,
      platform: "slack",
      raw: event,
    });
  }

  private async call<T = any>(method: string, payload: Record<string, unknown>): Promise<T> {
    const res = await fetchWithTimeout(`${API_BASE}/${method}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
      timeoutMs: 20000,
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) throw new Error(`Slack ${method} 失败：${data?.error ?? res.status}`);
    return data as T;
  }

  async sendText(target: PlatformTarget, text: string, _options?: SendOptions): Promise<void> {
    if (!target.channelId) throw new Error("Slack 投递地址缺少 channelId");
    const parts = splitMessage(text, 3900);
    for (const part of parts) {
      await this.call("chat.postMessage", { channel: target.channelId, text: part });
      if (parts.length > 1) await sleep(200);
    }
  }

  async sendImage(target: PlatformTarget, image: OutboundImage, _options?: SendOptions): Promise<void> {
    if (!target.channelId) throw new Error("Slack 投递地址缺少 channelId");
    let buf: Buffer | null = null;
    let filename = "image.png";
    let mime = "image/png";
    if (image.base64) {
      buf = Buffer.from(image.base64, "base64");
    } else if (image.url) {
      const res = await fetchWithTimeout(image.url, { timeoutMs: 20000 });
      if (!res.ok) throw new Error(`Slack 图片下载失败：${res.status}`);
      buf = Buffer.from(await res.arrayBuffer());
      mime = res.headers.get("content-type") ?? mime;
      filename = image.url.split("?")[0].split("/").pop() || filename;
    }
    if (!buf) throw new Error("缺少图片数据");
    const form = new FormData();
    form.append("channels", target.channelId);
    form.append("filename", filename);
    form.append("file", new Blob([buf], { type: mime }), filename);
    const res = await fetchWithTimeout(`${API_BASE}/files.upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}` },
      body: form as any,
      timeoutMs: 30000,
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) throw new Error(`Slack 图片上传失败：${data?.error ?? res.status}`);
  }
}

function stripMentions(content: string): string {
  return content.replace(/<@[A-Z0-9]+>/g, " ").replace(/\s+/g, " ");
}
