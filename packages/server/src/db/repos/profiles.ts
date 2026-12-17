import type Database from "better-sqlite3";
import { getDb } from "../index";
import type { ProactivePlan, UserHabits, UserProfile } from "../../types";
import { newId } from "../../utils/id";
import { safeJsonParse, toJson } from "../../utils/json";

const emptyHabits: UserHabits = {
  activeHours: [],
  expressions: [],
  interests: [],
  emotionTriggers: [],
  summary: "",
};

function parsePlan(raw: unknown): ProactivePlan | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const obj = safeJsonParse<ProactivePlan | null>(raw, null);
  if (!obj || typeof obj !== "object") return null;
  if (!Number.isFinite(Number(obj.nextAt))) return null;
  return obj;
}

function map(row: any): UserProfile {
  return {
    id: row.id,
    userId: row.user_id,
    personaId: row.persona_id,
    habits: safeJsonParse<UserHabits>(row.habits, emptyHabits),
    lastInteractionAt: row.last_interaction_at,
    lastProactiveAt: row.last_proactive_at,
    lastDailyAt: row.last_daily_at ?? null,
    dailyCount: row.daily_count ?? 0,
    dailyCountDate: row.daily_count_date ?? null,
    nextProactiveAt: row.next_proactive_at ?? null,
    proactiveQuota: row.proactive_quota ?? 0,
    proactiveSent: row.proactive_sent ?? 0,
    proactivePlan: parsePlan(row.proactive_plan),
    lastDailyTz: row.last_daily_tz ?? null,
  };
}

export const profileRepo = {
  db(): Database.Database {
    return getDb();
  },
  find(personaId: string, userId: string): UserProfile | null {
    const row = this.db()
      .prepare(`SELECT * FROM user_profiles WHERE persona_id = ? AND user_id = ?`)
      .get(personaId, userId);
    return row ? map(row) : null;
  },
  ensure(personaId: string, userId: string): UserProfile {
    const existing = this.find(personaId, userId);
    if (existing) return existing;
    const id = newId("usr_");
    this.db()
      .prepare(
        `INSERT INTO user_profiles (id, user_id, persona_id, habits, last_interaction_at, last_proactive_at) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, userId, personaId, toJson(emptyHabits), null, null);
    return this.find(personaId, userId)!;
  },
  listByPersona(personaId: string): UserProfile[] {
    return this.db().prepare(`SELECT * FROM user_profiles WHERE persona_id = ?`).all(personaId).map(map);
  },
  updateHabits(personaId: string, userId: string, habits: Partial<UserHabits>): UserProfile {
    const profile = this.ensure(personaId, userId);
    const merged = { ...profile.habits, ...habits };
    this.db()
      .prepare(`UPDATE user_profiles SET habits = ? WHERE id = ?`)
      .run(toJson(merged), profile.id);
    return { ...profile, habits: merged };
  },
  touchInteraction(personaId: string, userId: string, ts = Date.now()): void {
    const profile = this.ensure(personaId, userId);
    this.db().prepare(`UPDATE user_profiles SET last_interaction_at = ? WHERE id = ?`).run(ts, profile.id);
  },
  touchProactive(personaId: string, userId: string, ts = Date.now()): void {
    const profile = this.ensure(personaId, userId);
    this.db().prepare(`UPDATE user_profiles SET last_proactive_at = ? WHERE id = ?`).run(ts, profile.id);
  },
  touchDaily(personaId: string, userId: string, ts = Date.now()): void {
    const profile = this.ensure(personaId, userId);
    this.db().prepare(`UPDATE user_profiles SET last_daily_at = ? WHERE id = ?`).run(ts, profile.id);
  },
  /**
   * 记录一次每日问候发送：跨天（或切换时区）自动把计数归零后再 +1，并返回新的当日计数。
   *
   * 时区切换必须重置计数：日期字符串是按 settings.timezone 计算的，切到另一个时区后
   * 「今天」变了，沿用旧计数会出现「刚换时区就不再问候」或「换时区多问候一次」。
   */
  recordDailySend(personaId: string, userId: string, date: string, ts = Date.now(), timezone?: string): number {
    const profile = this.ensure(personaId, userId);
    const tz = timezone ?? profile.lastDailyTz;
    const sameWindow = profile.dailyCountDate === date && (profile.lastDailyTz ?? tz) === tz;
    const next = sameWindow ? profile.dailyCount + 1 : 1;
    this.db()
      .prepare(
        `UPDATE user_profiles SET last_daily_at = ?, daily_count = ?, daily_count_date = ?, last_daily_tz = ? WHERE id = ?`,
      )
      .run(ts, next, date, tz ?? null, profile.id);
    return next;
  },
  /** 保存模型给出的主动消息规划，并同步到用户档案的当前配额。 */
  savePlan(personaId: string, userId: string, plan: ProactivePlan): UserProfile {
    const profile = this.ensure(personaId, userId);
    this.db()
      .prepare(
        `UPDATE user_profiles SET next_proactive_at = ?, proactive_quota = ?, proactive_sent = 0, proactive_plan = ? WHERE id = ?`,
      )
      .run(plan.nextAt, plan.quota, toJson(plan), profile.id);
    return this.find(personaId, userId)!;
  },
  /** 清空规划（用户回复后重新规划 / 规划过期）。 */
  clearPlan(personaId: string, userId: string): void {
    const profile = this.ensure(personaId, userId);
    this.db()
      .prepare(
        `UPDATE user_profiles SET next_proactive_at = NULL, proactive_quota = 0, proactive_sent = 0, proactive_plan = NULL WHERE id = ?`,
      )
      .run(profile.id);
  },
  /** 计数一次已发送的主动消息，返回当前周期内已发条数。 */
  recordProactiveSend(personaId: string, userId: string, ts = Date.now()): number {
    const profile = this.ensure(personaId, userId);
    const next = profile.proactiveSent + 1;
    this.db()
      .prepare(`UPDATE user_profiles SET proactive_sent = ?, last_proactive_at = ? WHERE id = ?`)
      .run(next, ts, profile.id);
    return next;
  },
};
