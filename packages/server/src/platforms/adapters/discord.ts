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

const API_BASE = "https://discord.com/api/v10";
// GUILDS + GUILD_MESSAGES + DIRECT_MESSAGES + MESSAGE_CONTENT
const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

/**
 * Discord 适配器：Gateway WebSocket 收消息，REST 发消息。
 * 注意：需要在开发者后台开启 MESSAGE CONTENT INTENT，否则 content 为空。
 */
export class DiscordAdapter implements PlatformAdapter {
  readonly platform = "discord";
  private state: PlatformState = "stopped";
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private running = false;
  private seq: number | null = null;
  private botUserId: string | null = null;
  private connectedAt?: number;
  private attempts = 0;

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
    this.clearTimers();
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

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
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
      const res = await fetchWithTimeout(`${API_BASE}/gateway/bot`, {
        headers: { Authorization: `Bot ${this.token}` },
        timeoutMs: 15000,
      });
      const text = await res.text();
      let info: any;
      try {
        info = JSON.parse(text);
      } catch {
        throw new Error(`Discord gateway 响应解析失败（${res.status}）`);
      }
      if (!res.ok || !info?.url) throw new Error(`获取 Discord gateway 失败：${info?.message ?? res.status}`);

      const ws = new WebSocket(`${info.url}?v=10&encoding=json`);
      this.ws = ws;

      ws.on("message", (raw) => this.handleMessage(raw.toString()));
      ws.on("close", (code, reason) => {
        logger.warn({ botId: this.bot.id, code, reason: reason.toString() }, "discord gateway closed");
        this.clearTimers();
        if (this.running) this.scheduleReconnect();
      });
      ws.on("error", (err) => {
        logger.error({ botId: this.bot.id, err: err.message }, "discord gateway error");
        this.setState("error", err.message);
      });
    } catch (err) {
      this.setState("error", (err as Error).message);
      this.scheduleReconnect();
    }
  }

  private send(payload: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private handleMessage(raw: string): void {
    let payload: any;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof payload.s === "number") this.seq = payload.s;

    switch (payload.op) {
      case 10: {
        // HELLO
        const interval = Number(payload.d?.heartbeat_interval ?? 41250);
        this.send({ op: 2, d: { token: this.token, intents: INTENTS, properties: { os: process.platform, browser: "personabot", device: "personabot" } } });
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => this.send({ op: 1, d: this.seq }), interval);
        break;
      }
      case 11:
        // HEARTBEAT_ACK
        break;
      case 1:
        this.send({ op: 1, d: this.seq });
        break;
      case 7:
        this.reconnectNow();
        break;
      case 0:
        this.handleDispatch(payload.t, payload.d);
        break;
      default:
        break;
    }
  }

  private handleDispatch(type: string | undefined, d: any): void {
    if (type === "READY") {
      this.attempts = 0;
      this.botUserId = d?.user?.id ?? null;
      this.setState("connected");
      logger.info({ botId: this.bot.id, user: d?.user?.username }, "discord gateway READY");
      return;
    }
    if (type === "MESSAGE_CREATE") this.handleCreate(d);
  }

  private handleCreate(d: any): void {
    if (!d || d.author?.bot) return;
    if (this.botUserId && d.author?.id === this.botUserId) return;
    const content: string = typeof d.content === "string" ? d.content : "";
    const rawAttachments: any[] = Array.isArray(d.attachments) ? d.attachments : [];
    // 服务器频道里仅在 @机器人 或被回复时响应，避免刷屏；私聊始终响应。
    if (d.guild_id && this.botUserId) {
      const mentioned =
        (Array.isArray(d.mentions) && d.mentions.some((m: any) => m?.id === this.botUserId)) ||
        content.includes(`<@${this.botUserId}>`) ||
        content.includes(`<@!${this.botUserId}>`);
      const replyToBot = d.referenced_message?.author?.id === this.botUserId;
      if (!mentioned && !replyToBot) return;
    }
    const attachments: PlatformAttachment[] = rawAttachments.map((a) => ({
      url: a.url ?? a.proxy_url,
      filename: a.filename,
      contentType: a.content_type,
      size: a.size,
    }));
    const imageUrls = attachments
      .filter((a) => (a.contentType ?? "").startsWith("image/"))
      .map((a) => a.url)
      .filter((u): u is string => !!u);
    if (!content.trim() && attachments.length === 0) return;

    const isDm = !d.guild_id;
    const target: PlatformTarget = {
      kind: isDm ? "c2c" : "group",
      channelId: d.channel_id,
      guildId: d.guild_id ?? undefined,
      userId: d.author?.id,
    };

    this.onEvent(this.bot, {
      id: d.id,
      type: isDm ? "c2c" : "group",
      content: stripMentions(content).trim(),
      authorId: d.author?.id,
      authorName: d.author?.global_name ?? d.author?.username,
      msgId: d.id,
      groupOpenid: isDm ? undefined : d.channel_id,
      guildId: d.guild_id ?? undefined,
      channelId: d.channel_id,
      timestamp: d.timestamp ? Date.parse(d.timestamp) || Date.now() : Date.now(),
      attachments: attachments.length ? attachments : undefined,
      imageUrls: imageUrls.length ? imageUrls : undefined,
      target,
      platform: "discord",
      raw: d,
    });
  }

  private reconnectNow(): void {
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    this.clearTimers();
    this.scheduleReconnect();
  }

  private async rest(path: string, method: string, body?: unknown): Promise<any> {
    const res = await fetchWithTimeout(`${API_BASE}${path}`, {
      method,
      headers: { Authorization: `Bot ${this.token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs: 20000,
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) throw new Error(`Discord API ${path} 失败：${data?.message ?? res.status}`);
    return data;
  }

  async sendText(target: PlatformTarget, text: string, options?: SendOptions): Promise<void> {
    if (!target.channelId) throw new Error("Discord 投递地址缺少 channelId");
    const parts = splitMessage(text, 2000);
    for (let i = 0; i < parts.length; i++) {
      const body: Record<string, unknown> = { content: parts[i], allowed_mentions: { parse: [] } };
      if (i === 0 && options?.replyTo) body.message_reference = { message_id: options.replyTo, fail_if_not_exists: false };
      await this.rest(`/channels/${target.channelId}/messages`, "POST", body);
    }
  }

  async sendImage(target: PlatformTarget, image: OutboundImage, options?: SendOptions): Promise<void> {
    if (!target.channelId) throw new Error("Discord 投递地址缺少 channelId");
    if (image.url) {
      const body: Record<string, unknown> = { content: image.url };
      if (options?.replyTo) body.message_reference = { message_id: options.replyTo, fail_if_not_exists: false };
      await this.rest(`/channels/${target.channelId}/messages`, "POST", body);
      return;
    }
    if (!image.base64) throw new Error("缺少图片数据");
    const buf = Buffer.from(image.base64, "base64");
    const form = new FormData();
    form.append("payload_json", JSON.stringify({ content: "" }));
    form.append("files[0]", new Blob([buf], { type: "image/png" }), "image.png");
    const res = await fetchWithTimeout(`${API_BASE}/channels/${target.channelId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bot ${this.token}` },
      body: form as any,
      timeoutMs: 30000,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Discord 图片上传失败：${res.status} ${text.slice(0, 200)}`);
    }
  }
}

function stripMentions(content: string): string {
  return content.replace(/<@[!&]?\d+>/g, " ").replace(/\s+/g, " ");
}
