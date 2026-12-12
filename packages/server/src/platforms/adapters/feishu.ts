import { createDecipheriv, createHash } from "node:crypto";
import type { Bot, PlatformAttachment, PlatformTarget } from "../../types";
import { botRepo } from "../../db/repos/bots";
import { fetchWithTimeout } from "../../utils/http";
import { logger } from "../../logger";
import { rememberInboundMessage, sleep, splitMessage } from "../util";
import type {
  OutboundImage,
  PlatformAdapter,
  PlatformEventHandler,
  PlatformState,
  PlatformStatus,
  SendOptions,
} from "../types";

const API_BASE = "https://open.feishu.cn";

/**
 * 飞书 / Lark 适配器：事件订阅（HTTP 回调）收消息，OpenAPI 发消息。
 * 平台本身不支持出站长轮询，因此需要把回调地址暴露到公网。
 */
export class FeishuAdapter implements PlatformAdapter {
  readonly platform = "feishu";
  private state: PlatformState = "stopped";
  private connectedAt?: number;
  private tokenCache: { token: string; expiresAt: number } | null = null;

  constructor(
    private readonly bot: Bot,
    private readonly onEvent: PlatformEventHandler,
    private readonly onStatus?: (status: PlatformStatus) => void,
  ) {}

  get status(): PlatformStatus {
    return { botId: this.bot.id, state: this.state, connectedAt: this.connectedAt };
  }

  private get secret(): string {
    return botRepo.decryptedSecret(this.bot);
  }

  private setState(state: PlatformState, lastError?: string): void {
    this.state = state;
    if (state === "connected") this.connectedAt = Date.now();
    this.onStatus?.({ botId: this.bot.id, state, lastError, connectedAt: this.connectedAt });
  }

  async start(): Promise<void> {
    if (!this.bot.appId || !this.secret) {
      this.setState("error", "缺少 App ID 或 App Secret");
      return;
    }
    this.setState("connected");
  }

  stop(): void {
    this.tokenCache = null;
    this.setState("stopped");
  }

  private async tenantToken(): Promise<string> {
    if (this.tokenCache && this.tokenCache.expiresAt - Date.now() > 60_000) return this.tokenCache.token;
    const res = await fetchWithTimeout(`${API_BASE}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: this.bot.appId, app_secret: this.secret }),
      timeoutMs: 15000,
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok || data?.code !== 0 || !data?.tenant_access_token) {
      throw new Error(`获取飞书 tenant_access_token 失败：${data?.msg ?? res.status}`);
    }
    this.tokenCache = {
      token: data.tenant_access_token,
      expiresAt: Date.now() + Number(data.expire ?? 7200) * 1000,
    };
    return this.tokenCache.token;
  }

  async handleWebhook(
    body: unknown,
    _headers: Record<string, string | string[] | undefined>,
  ): Promise<unknown> {
    let payload: any = body;
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch {
        throw new Error("飞书回调不是有效 JSON");
      }
    }
    // 记录「本次回调是否真的走过解密」。只配 Encrypt Key 时，旧逻辑会因 key 存在而放行，
    // 但伪造回调只要不带 encrypt 字段就能跳过解密 → 明文伪造直接进管道。
    let decrypted = false;
    if (payload?.encrypt) {
      const key = this.bot.config.encryptKey;
      if (!key) throw new Error("飞书事件已加密，请在 Bot 配置里填写 Encrypt Key");
      payload = JSON.parse(decryptFeishu(payload.encrypt, key));
      decrypted = true;
    }
    const encryptKey = this.bot.config.encryptKey;
    // 配了 Encrypt Key 就等于声明「飞书侧已开启加密」，那么每个回调都必须带 encrypt。
    // 没带 = 不是飞书发的（或不是本 Bot 的），在 worker 层就拒绝，别等到 token 比对。
    if (encryptKey && !decrypted) {
      throw new Error("飞书已配置 Encrypt Key，但回调未加密，拒绝处理");
    }
    const expected = this.bot.config.verificationToken;
    const incoming = payload?.header?.token ?? payload?.token;
    // fail-closed：Encrypt Key 存在时，解密成功本身即是来源证明；
    // 两者都没配置等于回调完全开放（任何人都能伪造消息进管道），因此直接拒绝。
    if (!expected && !encryptKey) {
      throw new Error("飞书回调未配置 Verification Token 或 Encrypt Key，拒绝处理（请在 Bot 配置中填写其中一项）");
    }
    if (expected && incoming !== expected) {
      throw new Error("飞书 Verification Token 不匹配");
    }
    // challenge 必须放在凭据校验之后返回：旧顺序让任意人能对 /webhook 发一个
    // {type:"url_verification"} 就拿到 challenge 回显，等于用响应差异探测「哪个 botId 已配置」。
    // 已配置 Encrypt Key / Token 的合法首次配置仍然能通过（上面两道校验已放行）。
    if (payload?.type === "url_verification") {
      return { challenge: payload.challenge };
    }
    // 短窗口去重：签名/开放凭据只能证明报文来自平台，不能证明不是旧报文重复投递。
    // 与钉钉共用同一份内存结构（platforms/util.ts）。
    const eventId = String(
      payload?.header?.event_id ?? payload?.uuid ?? payload?.event?.message?.message_id ?? "",
    );
    if (eventId && !rememberInboundMessage(this.bot.id, eventId)) {
      logger.warn({ botId: this.bot.id, eventId }, "feishu duplicate event ignored");
      return { code: 0 };
    }
    const eventType = payload?.header?.event_type ?? payload?.event?.type;
    if (eventType === "im.message.receive_v1" && payload.event) {
      await this.handleMessage(payload.event).catch((err) =>
        logger.warn({ botId: this.bot.id, err: (err as Error).message }, "feishu message handling failed"),
      );
    }
    return { code: 0 };
  }

  private async handleMessage(ev: any): Promise<void> {
    const message = ev?.message;
    const sender = ev?.sender;
    if (!message || !sender) return;
    const chatId: string = message.chat_id;
    const msgId: string = message.message_id;
    const isGroup = message.chat_type !== "p2p";

    let content = "";
    const attachments: PlatformAttachment[] = [];
    const imageUrls: string[] = [];

    if (message.message_type === "text") {
      try {
        content = String(JSON.parse(message.content ?? "{}").text ?? "");
      } catch {
        content = "";
      }
    } else if (message.message_type === "image") {
      let imageKey = "";
      try {
        imageKey = String(JSON.parse(message.content ?? "{}").image_key ?? "");
      } catch {
        imageKey = "";
      }
      if (imageKey) {
        const token = await this.tenantToken();
        const url = `${API_BASE}/open-apis/im/v1/messages/${msgId}/resources/${imageKey}?type=image`;
        attachments.push({
          url,
          filename: "image",
          contentType: "image/png",
          headers: { Authorization: `Bearer ${token}` },
        });
        imageUrls.push(url);
      }
    } else if (message.message_type === "post") {
      // 富文本：尽量抽取纯文本
      try {
        const post = JSON.parse(message.content ?? "{}");
        const collect = (node: any): string => {
          if (!node) return "";
          if (typeof node === "string") return node;
          if (Array.isArray(node)) return node.map(collect).join("");
          if (node.tag === "text") return node.text ?? "";
          if (node.content) return collect(node.content);
          return "";
        };
        content = collect(post).trim();
      } catch {
        content = "";
      }
    }

    if (!content.trim() && attachments.length === 0) return;

    const openId = sender.sender_id?.open_id ?? sender.sender_id?.user_id ?? "unknown";
    const target: PlatformTarget = {
      kind: isGroup ? "group" : "c2c",
      chatId,
      userId: openId,
      groupId: isGroup ? chatId : undefined,
      channelId: chatId,
    };

    this.onEvent(this.bot, {
      id: msgId,
      type: isGroup ? "group" : "c2c",
      content: content.trim(),
      authorId: openId,
      authorName: sender.sender_id?.union_id ?? undefined,
      msgId,
      groupOpenid: isGroup ? chatId : undefined,
      channelId: chatId,
      timestamp: Number(ev?.message?.create_time ?? 0) || Date.now(),
      attachments: attachments.length ? attachments : undefined,
      imageUrls: imageUrls.length ? imageUrls : undefined,
      faces: undefined,
      target,
      platform: "feishu",
      raw: ev,
    });
  }

  private async sendMessage(
    target: PlatformTarget,
    msgType: "text" | "image",
    content: Record<string, unknown>,
    replyTo?: string,
  ): Promise<void> {
    const token = await this.tenantToken();
    const chatId = target.chatId ?? target.channelId;
    const path = replyTo
      ? `/open-apis/im/v1/messages/${encodeURIComponent(replyTo)}/reply`
      : `/open-apis/im/v1/messages?receive_id_type=chat_id`;
    const body: Record<string, unknown> = { msg_type: msgType, content: JSON.stringify(content) };
    if (!replyTo) body.receive_id = chatId;
    const res = await fetchWithTimeout(`${API_BASE}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      timeoutMs: 20000,
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok || data?.code !== 0) {
      throw new Error(`飞书发送失败：${data?.msg ?? res.status}`);
    }
  }

  async sendText(target: PlatformTarget, text: string, options?: SendOptions): Promise<void> {
    if (!target.chatId && !target.channelId) throw new Error("飞书投递地址缺少 chat_id");
    const parts = splitMessage(text, 4000);
    for (let i = 0; i < parts.length; i++) {
      await this.sendMessage(target, "text", { text: parts[i] }, i === 0 ? options?.replyTo : undefined);
      if (parts.length > 1) await sleep(200);
    }
  }

  async sendImage(target: PlatformTarget, image: OutboundImage, options?: SendOptions): Promise<void> {
    const token = await this.tenantToken();
    let buf: Buffer | null = null;
    let mime = "image/png";
    if (image.base64) {
      buf = Buffer.from(image.base64, "base64");
    } else if (image.url) {
      const res = await fetchWithTimeout(image.url, { timeoutMs: 20000 });
      if (!res.ok) throw new Error(`飞书图片下载失败：${res.status}`);
      buf = Buffer.from(await res.arrayBuffer());
      mime = res.headers.get("content-type") ?? mime;
    }
    if (!buf) throw new Error("缺少图片数据");

    const form = new FormData();
    form.append("image_type", "message");
    form.append("image", new Blob([buf], { type: mime }), "image.png");
    const res = await fetchWithTimeout(`${API_BASE}/open-apis/im/v1/images`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form as any,
      timeoutMs: 30000,
    });
    const data: any = await res.json().catch(() => null);
    const imageKey = data?.data?.image_key;
    if (!res.ok || data?.code !== 0 || !imageKey) {
      throw new Error(`飞书图片上传失败：${data?.msg ?? res.status}`);
    }
    await this.sendMessage(target, "image", { image_key: imageKey }, options?.replyTo);
  }
}

/** 飞书事件加密：AES-256-CBC，key = sha256(encryptKey)，iv 为密文前 16 字节。 */
function decryptFeishu(encrypted: string, encryptKey: string): string {
  const key = createHash("sha256").update(encryptKey).digest();
  const buf = Buffer.from(encrypted, "base64");
  const iv = buf.subarray(0, 16);
  const data = buf.subarray(16);
  const decipher = createDecipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}
