import type Database from "better-sqlite3";
import { getDb } from "../index";
import { now } from "../../utils/id";

/**
 * 主动消息待发队列。
 *
 * 模型规划一次主动搭话时，会连续写入 quota 行（同一次规划的第 1..N 条），
 * 调度器每到点取一行、发送、置 consumed_at。这样：
 * - 「哪条什么时候发」是持久化的事实，重启后不丢；
 * - 单条发送失败只影响该行，不会把整轮规划作废；
 * - 用户一回复就可以把该用户剩余待发行全部丢弃，避免「刚聊完又主动找」。
 */
export interface ProactivePlanRow {
  id: string;
  personaId: string;
  botId: string;
  userId: string;
  dueAt: number;
  kind: string;
  quotaIndex: number;
  quotaTotal: number;
  maxParagraphs: number;
  maxLines: number;
  heat: number;
  reason: string;
  createdAt: number;
  consumedAt: number | null;
}

function map(row: any): ProactivePlanRow {
  return {
    id: row.id,
    personaId: row.persona_id,
    botId: row.bot_id,
    userId: row.user_id,
    dueAt: row.due_at,
    kind: row.kind ?? "revisit",
    quotaIndex: row.quota_index ?? 1,
    quotaTotal: row.quota_total ?? 1,
    maxParagraphs: row.max_paragraphs ?? 2,
    maxLines: row.max_lines ?? 6,
    heat: row.heat ?? 5,
    reason: row.reason ?? "",
    createdAt: row.created_at,
    consumedAt: row.consumed_at ?? null,
  };
}

export interface ProactivePlanInput {
  personaId: string;
  botId: string;
  userId: string;
  dueAt: number;
  kind?: string;
  quotaIndex?: number;
  quotaTotal?: number;
  maxParagraphs?: number;
  maxLines?: number;
  heat?: number;
  reason?: string;
}

export const proactivePlanRepo = {
  db(): Database.Database {
    return getDb();
  },
  insert(input: ProactivePlanInput): ProactivePlanRow {
    const id = `pp_${now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    this.db()
      .prepare(
        `INSERT INTO proactive_plans
           (id, persona_id, bot_id, user_id, due_at, kind, quota_index, quota_total, max_paragraphs, max_lines, heat, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.personaId,
        input.botId,
        input.userId,
        input.dueAt,
        input.kind ?? "revisit",
        input.quotaIndex ?? 1,
        input.quotaTotal ?? 1,
        input.maxParagraphs ?? 2,
        input.maxLines ?? 6,
        input.heat ?? 5,
        input.reason ?? "",
        now(),
      );
    return this.find(id)!;
  },
  find(id: string): ProactivePlanRow | null {
    const row = this.db().prepare(`SELECT * FROM proactive_plans WHERE id = ?`).get(id);
    return row ? map(row) : null;
  },
  /** 到点且未消费的待发行（按到期时间升序）。 */
  due(ts = now(), limit = 20): ProactivePlanRow[] {
    return this.db()
      .prepare(
        `SELECT * FROM proactive_plans WHERE consumed_at IS NULL AND due_at <= ? ORDER BY due_at ASC LIMIT ?`,
      )
      .all(ts, limit)
      .map(map);
  },
  /** 某用户最早的一条待发行（用于展示「下次主动时间」）。 */
  nextForUser(personaId: string, userId: string): ProactivePlanRow | null {
    const row = this.db()
      .prepare(
        `SELECT * FROM proactive_plans WHERE persona_id = ? AND user_id = ? AND consumed_at IS NULL ORDER BY due_at ASC LIMIT 1`,
      )
      .get(personaId, userId);
    return row ? map(row) : null;
  },
  listPending(personaId?: string, limit = 200): ProactivePlanRow[] {
    const sql = personaId
      ? `SELECT * FROM proactive_plans WHERE consumed_at IS NULL AND persona_id = ? ORDER BY due_at ASC LIMIT ?`
      : `SELECT * FROM proactive_plans WHERE consumed_at IS NULL ORDER BY due_at ASC LIMIT ?`;
    const args = personaId ? [personaId, limit] : [limit];
    return this.db().prepare(sql).all(...args).map(map);
  },
  consume(id: string, ts = now()): void {
    this.db().prepare(`UPDATE proactive_plans SET consumed_at = ? WHERE id = ?`).run(ts, id);
  },
  /** 丢弃某用户剩余待发行（用户回复 / 重新规划时调用）。 */
  dropPendingForUser(personaId: string, userId: string): number {
    const info = this.db()
      .prepare(`DELETE FROM proactive_plans WHERE persona_id = ? AND user_id = ? AND consumed_at IS NULL`)
      .run(personaId, userId);
    return info.changes;
  },
  /** 清理历史：已消费或过期太久的行。 */
  prune(olderThan: number): number {
    const info = this.db()
      .prepare(`DELETE FROM proactive_plans WHERE due_at < ? OR (consumed_at IS NOT NULL AND consumed_at < ?)`)
      .run(olderThan, olderThan);
    return info.changes;
  },
};
