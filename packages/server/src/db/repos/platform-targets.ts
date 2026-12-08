import type Database from "better-sqlite3";
import { getDb } from "../index";
import { now } from "../../utils/id";
import type { PlatformTarget } from "../../types";

/**
 * 记录每个 Bot 对每个用户最后一次可用的消息投递地址。
 *
 * 主动消息 / 每日问候没有入站事件可依赖，必须靠这张表知道
 * Telegram 的 chat_id、Discord/Slack 的 channel、飞书的 chat_id、
 * 钉钉的 sessionWebhook 等平台差异。
 */
export const platformTargetRepo = {
  db(): Database.Database {
    return getDb();
  },
  upsert(botId: string, userId: string, target: PlatformTarget): void {
    this.db()
      .prepare(
        `INSERT INTO platform_targets (bot_id, user_id, target, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(bot_id, user_id) DO UPDATE SET target = excluded.target, updated_at = excluded.updated_at`,
      )
      .run(botId, userId, JSON.stringify(target), now());
  },
  get(botId: string, userId: string): PlatformTarget | null {
    const row = this.db()
      .prepare(`SELECT target FROM platform_targets WHERE bot_id = ? AND user_id = ?`)
      .get(botId, userId) as any;
    if (!row) return null;
    try {
      return JSON.parse(row.target) as PlatformTarget;
    } catch {
      return null;
    }
  },
  remove(botId: string): void {
    this.db().prepare(`DELETE FROM platform_targets WHERE bot_id = ?`).run(botId);
  },
};
