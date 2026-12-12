import { botRepo } from "../db/repos/bots";
import { platformTargetRepo } from "../db/repos/platform-targets";
import { refreshExpiringTokens } from "../qq/token";
import { logger } from "../logger";
import type { Bot, BotPlatform, PlatformEvent, PlatformTarget } from "../types";
import { isBotPlatform } from "./catalog";
import type {
  OutboundImage,
  PlatformAdapter,
  PlatformEventHandler,
  PlatformStatus,
  SendOptions,
} from "./types";
import { QQAdapter } from "./adapters/qq";
import { TelegramAdapter } from "./adapters/telegram";
import { DiscordAdapter } from "./adapters/discord";
import { SlackAdapter } from "./adapters/slack";
import { FeishuAdapter } from "./adapters/feishu";
import { DingTalkAdapter } from "./adapters/dingtalk";
import { fallbackTarget } from "./util";

/**
 * 多平台 Bot 管理器。
 *
 * 为每个启用的 Bot 维护一个适配器实例：网关/长轮询/Socket 模式会主动连接，
 * Webhook 平台则处于「就绪」状态，等待平台回调进入 handleWebhook。
 */
export class PlatformManager {
  private adapters = new Map<string, PlatformAdapter>();
  private statuses = new Map<string, PlatformStatus>();
  private handler: PlatformEventHandler | null = null;

  setHandler(handler: PlatformEventHandler): void {
    this.handler = handler;
  }

  private dispatch(bot: Bot, event: PlatformEvent): void {
    event.platform = bot.platform;
    event.target = event.target ?? fallbackTarget(event);
    if (event.target && event.authorId) {
      try {
        platformTargetRepo.upsert(bot.id, event.authorId, event.target);
      } catch (err) {
        logger.warn({ botId: bot.id, err: (err as Error).message }, "persist platform target failed");
      }
    }
    if (!this.handler) {
      logger.warn({ botId: bot.id, platform: bot.platform }, "no platform event handler registered");
      return;
    }
    try {
      this.handler(bot, event);
    } catch (err) {
      logger.error({ botId: bot.id, err: (err as Error).message }, "platform event handler threw");
    }
  }

  private createAdapter(bot: Bot): PlatformAdapter {
    const onEvent: PlatformEventHandler = (b, e) => this.dispatch(b, e);
    // A-15：状态从 connected → error 时补一条 warn。
    // 旧实现只把 state/lastError 塞进内存 Map，日志里一片安静（实测假 token 建 Bot 后
    // warn=0 error=0），运维只能靠状态接口才发现「Bot 起不来」。
    const onStatus = (status: PlatformStatus) => {
      const previous = this.statuses.get(status.botId);
      this.statuses.set(status.botId, status);
      if (status.state === "error" && previous?.state !== "error") {
        logger.warn(
          { botId: status.botId, platform: bot.platform, botName: bot.name, err: status.lastError ?? null },
          "platform adapter entered error state",
        );
      }
    };
    switch (bot.platform) {
      case "telegram":
        return new TelegramAdapter(bot, onEvent, onStatus);
      case "discord":
        return new DiscordAdapter(bot, onEvent, onStatus);
      case "slack":
        return new SlackAdapter(bot, onEvent, onStatus);
      case "feishu":
        return new FeishuAdapter(bot, onEvent, onStatus);
      case "dingtalk":
        return new DingTalkAdapter(bot, onEvent, onStatus);
      case "qq":
      default:
        return new QQAdapter(bot, onEvent, onStatus);
    }
  }

  private adapterFor(bot: Bot): PlatformAdapter {
    let adapter = this.adapters.get(bot.id);
    if (!adapter) {
      adapter = this.createAdapter(bot);
      this.adapters.set(bot.id, adapter);
    }
    return adapter;
  }

  async startAll(): Promise<void> {
    const bots = botRepo.listEnabled();
    for (const bot of bots) {
      await this.startBot(bot).catch((err) =>
        logger.error({ botId: bot.id, err: (err as Error).message }, "start bot failed"),
      );
    }
    logger.info({ count: bots.length }, "platform adapters started");
  }

  async startBot(bot: Bot): Promise<void> {
    if (this.adapters.has(bot.id)) return;
    const adapter = this.createAdapter(bot);
    this.adapters.set(bot.id, adapter);
    await adapter.start();
  }

  stopBot(botId: string): void {
    const adapter = this.adapters.get(botId);
    if (adapter) {
      adapter.stop();
      this.adapters.delete(botId);
    }
    this.statuses.set(botId, { botId, state: "stopped" });
  }

  async restartBot(bot: Bot): Promise<void> {
    this.stopBot(bot.id);
    if (bot.enabled) {
      await this.startBot(bot);
    }
  }

  stopAll(): void {
    for (const id of [...this.adapters.keys()]) {
      this.stopBot(id);
    }
  }

  /** 依据数据库状态与内存状态做差异同步。 */
  async reload(): Promise<void> {
    const bots = botRepo.list();
    const enabled = bots.filter((b) => b.enabled);
    const enabledIds = new Set(enabled.map((b) => b.id));

    for (const id of [...this.adapters.keys()]) {
      if (!enabledIds.has(id)) this.stopBot(id);
    }
    for (const bot of enabled) {
      if (!this.adapters.has(bot.id)) {
        await this.startBot(bot).catch((err) =>
          logger.error({ botId: bot.id, err: (err as Error).message }, "start bot failed during reload"),
        );
      }
    }
  }

  getStatuses(): PlatformStatus[] {
    const result: PlatformStatus[] = [];
    for (const bot of botRepo.list()) {
      const adapter = this.adapters.get(bot.id);
      const status = this.statuses.get(bot.id) ?? adapter?.status ?? { botId: bot.id, state: "stopped" as const };
      result.push({ ...status, botId: bot.id, ...(bot.enabled ? {} : { state: "stopped" as const }) });
    }
    return result;
  }

  getStatus(botId: string): PlatformStatus {
    return this.statuses.get(botId) ?? this.adapters.get(botId)?.status ?? { botId, state: "stopped" };
  }

  async sendText(bot: Bot, target: PlatformTarget, text: string, options?: SendOptions): Promise<void> {
    await this.adapterFor(bot).sendText(target, text, options);
  }

  async sendImage(bot: Bot, target: PlatformTarget, image: OutboundImage, options?: SendOptions): Promise<void> {
    await this.adapterFor(bot).sendImage(target, image, options);
  }

  /** 处理平台 HTTP 回调；返回给平台的响应体。 */
  async handleWebhook(
    platform: string,
    botId: string,
    body: unknown,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<unknown> {
    if (!isBotPlatform(platform)) throw new Error("未知平台");
    const bot = botRepo.find(botId);
    if (!bot || bot.platform !== (platform as BotPlatform)) throw new Error("Bot 不存在");
    const adapter = this.adapterFor(bot);
    if (!adapter.handleWebhook) throw new Error("该平台不支持 HTTP 回调");
    return adapter.handleWebhook(body, headers);
  }

  /** 定时任务：只刷新 QQ token，其它平台凭据长期有效或按需获取。 */
  async refreshTokens(): Promise<void> {
    await refreshExpiringTokens();
  }
}

export const platformManager = new PlatformManager();
