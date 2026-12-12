import { createHmac, timingSafeEqual } from "node:crypto";
import type { Bot, PlatformTarget } from "../../types";
import { botRepo } from "../../db/repos/bots";
import { assertPublicHttpUrl, fetchPublic } from "../../utils/url";
import { logger } from "../../logger";
import { headerValue, rememberInboundMessage, splitMessage } from "../util";
import type {
  OutboundImage,
  PlatformAdapter,
  PlatformEventHandler,
  PlatformState,
  PlatformStatus,
  SendOptions,
} from "../types";

/**
 * 钉钉适配器：机器人 HTTP 回调收消息。
 * 回复优先使用钉钉下发的 sessionWebhook（临时地址，约 1.5 小时有效）；
 * 配置了群机器人 Webhook 时，可作为主动消息的兜底通道。
 */

/** 回调 timestamp 允许的时钟偏差（钉钉签名不含 body，必须靠时间窗防重放）。 */
const DINGTALK_MAX_SKEW_MS = 5 * 60 * 1000;

export class DingTalkAdapter implements PlatformAdapter {
  readonly platform = "dingtalk";
  private state: PlatformState = "stopped";
  private connectedAt?: number;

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
      this.setState("error", "缺少 Client ID 或 Client Secret");
      return;
    }
    this.setState("connected");
  }

  stop(): void {
    this.setState("stopped");
  }

  async handleWebhook(
    body: unknown,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<unknown> {
    let payload: any = body;
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch {
        throw new Error("钉钉回调不是有效 JSON");
      }
    }
    if (!payload || typeof payload !== "object") return { errcode: 0 };

    // 若平台带签名，则用 AppSecret 校验，避免公网回调被伪造。
    const sign = headerValue(headers, "sign");
    const timestamp = headerValue(headers, "timestamp");
    const secret = this.secret;
    // fail-closed：Client Secret 在平台元数据里是必填项，所以缺少签名头只能解释为伪造请求。
    // 旧实现写成 `if (sign && timestamp && secret)`，攻击者不发这两个头即可整段跳过校验。
    if (!secret) throw new Error("钉钉回调未配置 Client Secret，无法校验来源");
    if (!sign || !timestamp) throw new Error("钉钉回调缺少签名头，拒绝处理");
    {
      const expected = createHmac("sha256", secret)
        .update(`${timestamp}\n${secret}`)
        .digest("base64");
      const a = Buffer.from(sign);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new Error("钉钉回调签名校验失败");
      }
      // 签名只覆盖 timestamp + secret、与请求体无关，因此抓到一次合法的 (sign,timestamp)
      // 就能长期重放任意 body。先验签（上面），再要求 timestamp 在 ±5 分钟内。
      const ts = Number(timestamp);
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > DINGTALK_MAX_SKEW_MS) {
        throw new Error("钉钉回调时间戳超出允许范围，拒绝处理");
      }
    }

    // 同一条消息在窗口内重复投递（或攻击者重放同一 body）只处理一次。
    const msgId = String(payload.msgId ?? payload.msgid ?? "");
    if (msgId && !rememberInboundMessage(this.bot.id, msgId)) {
      logger.warn({ botId: this.bot.id, msgId }, "dingtalk duplicate message ignored");
      return { errcode: 0 };
    }

    await this.handleMessage(payload).catch((err) =>
      logger.warn({ botId: this.bot.id, err: (err as Error).message }, "dingtalk message handling failed"),
    );
    return { errcode: 0 };
  }

  private async handleMessage(payload: any): Promise<void> {
    const msgtype: string = payload.msgtype ?? "text";
    let content = "";
    const imageUrls: string[] = [];
    if (msgtype === "text") {
      content = String(payload.text?.content ?? "");
    } else if (msgtype === "picture") {
      const url = payload.content?.picURL ?? payload.content?.downloadCode;
      if (typeof url === "string" && /^https?:\/\//.test(url)) imageUrls.push(url);
    } else if (msgtype === "markdown") {
      content = String(payload.markdown?.text ?? "");
    }
    if (!content.trim() && imageUrls.length === 0) return;

    const isGroup = payload.conversationType === "2";
    const authorId = String(payload.senderStaffId ?? payload.senderId ?? "unknown");
    const conversationId = String(payload.conversationId ?? authorId);
    const target: PlatformTarget = {
      kind: isGroup ? "group" : "c2c",
      chatId: conversationId,
      userId: authorId,
      groupId: isGroup ? conversationId : undefined,
      channelId: conversationId,
      sessionWebhook: typeof payload.sessionWebhook === "string" ? payload.sessionWebhook : undefined,
    };

    this.onEvent(this.bot, {
      id: String(payload.msgId ?? conversationId),
      type: isGroup ? "group" : "c2c",
      content: content.trim(),
      authorId,
      authorName: payload.senderNick ?? undefined,
      msgId: String(payload.msgId ?? conversationId),
      groupOpenid: isGroup ? conversationId : undefined,
      channelId: conversationId,
      timestamp: Number(payload.createAt ?? 0) || Date.now(),
      imageUrls: imageUrls.length ? imageUrls : undefined,
      target,
      platform: "dingtalk",
      raw: payload,
    });
  }

  private async webhookFor(target: PlatformTarget, image = false): Promise<string | null> {
    const candidate = image
      ? this.bot.config.robotWebhook || target.sessionWebhook || null
      : target.sessionWebhook || this.bot.config.robotWebhook || null;
    if (!candidate) return null;
    // sessionWebhook 来自回调体（未鉴权来源的输入前身）：出站前必须拒绝私网/环回地址，
    // 否则伪造回调可让服务端向任意内网地址 POST Bot 回复内容。
    //
    // 这里必须用「解析 DNS 后逐地址判定」的版本：只用字面量校验时，攻击者把自己域名
    // 的 A 记录指向 192.168.x / 169.254.169.254 就能绕过（盲打内网）。
    try {
      return await assertPublicHttpUrl(candidate, "钉钉回信地址");
    } catch (err) {
      logger.warn({ botId: this.bot.id, reason: (err as Error).message }, "dingtalk webhook rejected");
      return null;
    }
  }

  async sendText(target: PlatformTarget, text: string, _options?: SendOptions): Promise<void> {
    const webhook = await this.webhookFor(target);
    if (!webhook) throw new Error("钉钉缺少会话回调地址，请让用户先发一条消息");
    const parts = splitMessage(text, 4000);
    for (const part of parts) {
      // 用 fetchPublic 而不是 fetchWithTimeout：后者默认跟随重定向，
      // 一个公网 webhook 302 到 http://169.254.169.254/ 就能让服务端替攻击者打内网。
      // fetchPublic 对每一跳重新做公网校验（与附件下载共用同一份实现）。
      const res = await fetchPublic(webhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msgtype: "text", text: { content: part } }),
        timeoutMs: 20000,
        label: "钉钉回信地址",
      });
      const data: any = await res.json().catch(() => null);
      if (!res.ok || (data?.errcode !== undefined && data.errcode !== 0)) {
        throw new Error(`钉钉发送失败：${data?.errmsg ?? res.status}`);
      }
    }
  }

  async sendImage(target: PlatformTarget, image: OutboundImage, _options?: SendOptions): Promise<void> {
    if (!image.url) throw new Error("钉钉暂不支持 base64 图片，请提供图片地址");
    const webhook = await this.webhookFor(target, true);
    if (!webhook) throw new Error("钉钉缺少群机器人 Webhook，无法发送图片");
    // 同上：逐跳复检，3xx 指向私网即中止。
    const res = await fetchPublic(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msgtype: "markdown", markdown: { title: "图片", text: `![](${image.url})` } }),
      timeoutMs: 20000,
      label: "钉钉回信地址",
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok || (data?.errcode !== undefined && data.errcode !== 0)) {
      throw new Error(`钉钉图片发送失败：${data?.errmsg ?? res.status}`);
    }
  }
}
