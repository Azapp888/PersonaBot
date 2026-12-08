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

const API_BASE = "https://api.telegram.org";

/**
 * Telegram Bot API 适配器：长轮询 getUpdates，无需公网回调地址。
 * 仅依赖 bot token，图片通过 getFile 获取临时下载地址。
 */
export class TelegramAdapter implements PlatformAdapter {
  readonly platform = "telegram";
  private state: PlatformState = "stopped";
  private running = false;
  private offset = 0;
  private username = "";
  private botId = "";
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

  private setState(state: PlatformState, lastError?: string): void {
    this.state = state;
    if (state === "connected") this.connectedAt = Date.now();
    this.onStatus?.({ botId: this.bot.id, state, lastError, connectedAt: this.connectedAt });
  }

  private async api<T = any>(method: string, payload?: Record<string, unknown>, timeoutMs = 20000): Promise<T> {
    const res = await fetchWithTimeout(`${API_BASE}/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload ? JSON.stringify(payload) : undefined,
      timeoutMs,
    });
    const text = await res.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Telegram ${method} 响应解析失败（${res.status}）`);
    }
    if (!res.ok || data?.ok === false) {
      throw new Error(`Telegram ${method} 失败：${data?.description ?? res.status}`);
    }
    return data.result as T;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.setState("connecting");
    try {
      const me = await this.api<{ id?: number; username?: string }>("getMe");
      this.botId = String(me.id ?? "");
      this.username = me.username ?? "";
      this.setState("connected");
    } catch (err) {
      this.setState("error", (err as Error).message);
    }
    void this.loop();
  }

  stop(): void {
    this.running = false;
    this.setState("stopped");
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        // timeout=25 让 Telegram 挂起请求，fetch 超时需要比它更长。
        const updates = await this.api<any[]>(
          "getUpdates",
          { offset: this.offset, timeout: 25, allowed_updates: ["message"] },
          40000,
        );
        if (this.state !== "connected") this.setState("connected");
        for (const update of updates) {
          this.offset = Math.max(this.offset, Number(update.update_id) + 1);
          await this.handleUpdate(update).catch((err) =>
            logger.warn({ botId: this.bot.id, err: (err as Error).message }, "telegram update handling failed"),
          );
        }
      } catch (err) {
        if (!this.running) break;
        this.setState("reconnecting", (err as Error).message);
        await sleep(3000);
      }
    }
    if (this.state !== "stopped") this.setState("stopped");
  }

  private fileUrl(filePath: string): string {
    return `${API_BASE}/file/bot${this.token}/${filePath.replace(/^\/+/, "")}`;
  }

  private async handleUpdate(update: any): Promise<void> {
    const msg = update?.message ?? update?.edited_message;
    if (!msg || msg.from?.is_bot) return;
    const chat = msg.chat;
    if (!chat) return;
    const isGroup = chat.type === "group" || chat.type === "supergroup" || chat.type === "channel";
    const text: string = typeof msg.text === "string" ? msg.text : typeof msg.caption === "string" ? msg.caption : "";
    if (isGroup) {
      const mentioned =
        !!this.username && new RegExp(`@${escapeRegExp(this.username)}\\b`, "i").test(text);
      const replyToBot = !!this.botId && String(msg.reply_to_message?.from?.id ?? "") === this.botId;
      if (!mentioned && !replyToBot) return;
    }
    const content = isGroup ? stripMention(text, this.username) : text.trim();

    const attachments: PlatformAttachment[] = [];
    const imageUrls: string[] = [];

    // 图片：取最大尺寸
    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
      const largest = msg.photo[msg.photo.length - 1];
      const path = await this.getFilePath(largest.file_id);
      if (path) {
        const url = this.fileUrl(path);
        attachments.push({ url, filename: "photo.jpg", contentType: "image/jpeg", size: largest.file_size });
        imageUrls.push(url);
      }
    }
    // 图片文件
    if (msg.document && typeof msg.document.mime_type === "string" && msg.document.mime_type.startsWith("image/")) {
      const path = await this.getFilePath(msg.document.file_id);
      if (path) {
        const url = this.fileUrl(path);
        attachments.push({
          url,
          filename: msg.document.file_name ?? "image",
          contentType: msg.document.mime_type,
          size: msg.document.file_size,
        });
        imageUrls.push(url);
      }
    }
    // 非图片文件（文本类文件由上层解析）
    if (msg.document && !(typeof msg.document.mime_type === "string" && msg.document.mime_type.startsWith("image/"))) {
      const path = await this.getFilePath(msg.document.file_id);
      if (path) {
        attachments.push({
          url: this.fileUrl(path),
          filename: msg.document.file_name ?? "file",
          contentType: msg.document.mime_type ?? "application/octet-stream",
          size: msg.document.file_size,
        });
      }
    }

    if (!content && attachments.length === 0) return;

    const target: PlatformTarget = {
      kind: isGroup ? "group" : "c2c",
      chatId: String(chat.id),
      userId: String(msg.from?.id ?? chat.id),
      groupId: isGroup ? String(chat.id) : undefined,
      channelId: String(chat.id),
    };

    this.onEvent(this.bot, {
      id: String(msg.message_id),
      type: isGroup ? "group" : "c2c",
      content,
      authorId: String(msg.from?.id ?? chat.id),
      authorName:
        [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") || msg.from?.username || undefined,
      msgId: String(msg.message_id),
      groupOpenid: isGroup ? String(chat.id) : undefined,
      channelId: String(chat.id),
      timestamp: Number(msg.date ?? 0) * 1000 || Date.now(),
      attachments: attachments.length ? attachments : undefined,
      imageUrls: imageUrls.length ? imageUrls : undefined,
      target,
      platform: "telegram",
      raw: msg,
    });
  }

  private async getFilePath(fileId: string): Promise<string | null> {
    try {
      const file = await this.api<{ file_path?: string }>("getFile", { file_id: fileId });
      return file.file_path ?? null;
    } catch (err) {
      logger.warn({ botId: this.bot.id, err: (err as Error).message }, "telegram getFile failed");
      return null;
    }
  }

  async sendText(target: PlatformTarget, text: string, options?: SendOptions): Promise<void> {
    const chatId = target.chatId ?? target.userId;
    if (!chatId) throw new Error("Telegram 投递地址不完整");
    const parts = splitMessage(text, 4096);
    for (let i = 0; i < parts.length; i++) {
      const payload: Record<string, unknown> = {
        chat_id: chatId,
        text: parts[i],
        disable_web_page_preview: true,
      };
      if (i === 0 && options?.replyTo) {
        payload.reply_parameters = { message_id: Number(options.replyTo), allow_sending_without_reply: true };
      }
      await this.api("sendMessage", payload);
    }
  }

  async sendImage(target: PlatformTarget, image: OutboundImage, options?: SendOptions): Promise<void> {
    const chatId = target.chatId ?? target.userId;
    if (!chatId) throw new Error("Telegram 投递地址不完整");
    if (image.url) {
      await this.api("sendPhoto", { chat_id: chatId, photo: image.url });
      return;
    }
    if (!image.base64) throw new Error("缺少图片数据");
    const buf = Buffer.from(image.base64, "base64");
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("photo", new Blob([buf], { type: "image/png" }), "image.png");
    if (options?.replyTo) form.append("reply_to_message_id", options.replyTo);
    const res = await fetchWithTimeout(`${API_BASE}/bot${this.token}/sendPhoto`, {
      method: "POST",
      body: form as any,
      timeoutMs: 30000,
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok || data?.ok === false) {
      throw new Error(`Telegram sendPhoto 失败：${data?.description ?? res.status}`);
    }
  }
}

function stripMention(text: string, username: string): string {
  let out = text;
  if (username) {
    out = out.replace(new RegExp(`@${escapeRegExp(username)}\\b`, "gi"), " ");
  }
  return out.replace(/\s+/g, " ").trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
