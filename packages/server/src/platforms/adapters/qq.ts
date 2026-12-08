import type { Bot, PlatformEvent, PlatformTarget } from "../../types";
import { QQGateway } from "../../qq/gateway";
import { QQApiClient } from "../../qq/client";
import type {
  OutboundImage,
  PlatformAdapter,
  PlatformEventHandler,
  PlatformState,
  PlatformStatus,
  SendOptions,
} from "../types";

/**
 * QQ 适配器：包装现有的 WebSocket 网关与 OpenAPI 客户端，
 * 把 QQ 事件补上平台无关的 target / platform 字段后交给上层。
 */
export class QQAdapter implements PlatformAdapter {
  readonly platform = "qq";
  private state: PlatformState = "stopped";
  private readonly gateway: QQGateway;

  constructor(
    private readonly bot: Bot,
    onEvent: PlatformEventHandler,
    onStatus?: (status: PlatformStatus) => void,
  ) {
    this.gateway = new QQGateway(
      bot,
      (b, event) => {
        event.platform = "qq";
        event.target = targetOf(event);
        onEvent(b, event);
      },
      (status) => {
        this.state = status.state;
        onStatus?.({
          botId: status.botId,
          state: status.state,
          lastError: status.lastError,
          connectedAt: status.connectedAt,
        });
      },
    );
  }

  get status(): PlatformStatus {
    return { botId: this.bot.id, state: this.state };
  }

  start(): Promise<void> {
    return this.gateway.start();
  }

  stop(): void {
    this.gateway.stop();
    this.state = "stopped";
  }

  async sendText(target: PlatformTarget, text: string, options?: SendOptions): Promise<void> {
    const client = new QQApiClient(this.bot);
    const seq = options?.seq ?? 1;
    if (target.kind === "c2c" && target.userId) {
      await client.sendC2C(target.userId, text, options?.replyTo, seq);
      return;
    }
    if (target.kind === "group" && target.groupId) {
      await client.sendGroup(target.groupId, text, options?.replyTo, seq);
      return;
    }
    if (target.kind === "guild" && target.channelId) {
      await client.sendGuildChannel(target.channelId, text, options?.replyTo);
      return;
    }
    if (target.kind === "direct" && target.guildId) {
      await client.sendDirect(target.guildId, text, options?.replyTo);
      return;
    }
    throw new Error("QQ 投递地址不完整");
  }

  async sendImage(target: PlatformTarget, image: OutboundImage, options?: SendOptions): Promise<void> {
    if (target.kind !== "c2c" && target.kind !== "group") {
      if (image.url) {
        await this.sendText(target, image.url, options);
        return;
      }
      throw new Error("当前 QQ 会话不支持发送图片");
    }
    const client = new QQApiClient(this.bot);
    const scope =
      target.kind === "c2c"
        ? ({ type: "c2c", openid: target.userId! } as const)
        : ({ type: "group", groupOpenid: target.groupId! } as const);
    const fileInfo = await client.uploadFile(scope, { url: image.url, base64: image.base64 });
    if (!fileInfo) throw new Error("QQ 图片上传失败");
    await client.sendImageByFileInfo(scope, fileInfo, options?.replyTo, options?.seq ?? 1);
  }
}

function targetOf(event: PlatformEvent): PlatformTarget {
  if (event.type === "c2c") return { kind: "c2c", userId: event.authorId };
  if (event.type === "group") return { kind: "group", groupId: event.groupOpenid, chatId: event.groupOpenid };
  return { kind: event.type, guildId: event.guildId, channelId: event.channelId };
}
