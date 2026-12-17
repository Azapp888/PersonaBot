import { botRepo } from "../db/repos/bots";
import { personaRepo } from "../db/repos/personas";
import { profileRepo } from "../db/repos/profiles";
import { proactivePlanRepo } from "../db/repos/proactive-plans";
import { logRepo } from "../db/repos/logs";
import { resolveProviderForPersona } from "../llm/factory";
import { settingsService } from "../settings/service";
import { systemClock, timeContextLine } from "../utils/clock";
import { logger } from "../logger";
import { sysLog } from "../logging";
import type { Bot, Persona, ProactivePlan, UserProfile } from "../types";

/**
 * 主动消息智能规划。
 *
 * 每天和用户聊完天（每轮回复结束、或定时兜底），让「全局模型」根据最近一段时间的
 * 聊天热度决定：
 * 1. 下一次主动发消息的时间；
 * 2. 这一轮最多主动发几条；
 * 3. 每条回复最多几行话 / 几段话。
 *
 * 规划结果同时写进 user_profiles（当前配额与展示用）和 proactive_plans（待发队列），
 * 由调度器按时间取行发送，重启不丢。
 */

const HOUR = 60 * 60 * 1000;

const PLANNER_SYSTEM = `你是一个「主动消息规划器」，负责替角色决定下次主动找用户聊天的时间与篇幅。
你会拿到：角色设定摘要、与某个用户最近的聊天记录（含时间）、以及当前的各类限制。

请判断近期聊天的热度与节奏，并只输出一个 JSON 对象：
{"nextInMinutes": 数字, "quota": 数字, "maxLines": 数字, "maxParagraphs": 数字, "heat": 数字, "reason": "一句话理由"}

字段含义与取值规则：
- nextInMinutes：距离现在多少分钟后主动发第一条。必须 >= MIN_GAP_MINUTES，且 <= MAX_GAP_HOURS*60。
- quota：这一轮主动最多发几条（1 到 MAX_QUOTA）。热度高、对方回得快、话题没聊完 → 发多条；对方冷淡、刚吵完架、很久没回 → 1 条或更少。
- maxLines：每条回复最多几行（1-12）。对方回复短、聊天节奏快 → 少；在聊长话题、倾诉 → 多。
- maxParagraphs：每条回复最多几段（1-4），与 maxLines 配合。
- heat：0-10 的近期热度评分。
- reason：一句话中文理由，仅用于日志。

热度判断参考：
- 最近互动频繁、回复间隔短、消息长、有情绪波动或约定 → 热度高，尽快联系，可多几条；
- 最近冷淡、回复间隔长、以事务性内容为主、深夜或清晨 → 热度低，拉长时间，只发 1 条；
- 刚结束一段完整对话 → 30 分钟到几小时后可以自然接话；
- 用户最后一条消息是在问问题、或明显没聊完 → 尽快回访；
- 用户最后一条是「我去忙了 / 睡了 / 再见」 → 拉长到次日或更久。

只输出 JSON，不要解释、不要代码块。`;

/** 模型输出里可能出现的可调参数（只用于规划，不落库）。 */
export interface PlannerBounds {
  minGapMinutes: number;
  maxGapHours: number;
  maxQuota: number;
}

export function plannerBounds(): PlannerBounds {
  const s = settingsService.get();
  return {
    minGapMinutes: Math.max(1, s.proactivePlanMinGapMinutes),
    maxGapHours: Math.max(1, s.proactivePlanMaxGapHours),
    maxQuota: Math.min(10, Math.max(1, s.proactivePlanMaxQuota)),
  };
}

interface PlannerOutput {
  nextInMinutes: number;
  quota: number;
  maxLines: number;
  maxParagraphs: number;
  heat: number;
  reason: string;
}

/** 从模型输出中稳健地提取 JSON（容忍代码块与前后废话）。 */
export function extractPlannerJson(raw: string): any | null {
  const cleaned = raw.replace(/```json/gi, "```");
  const segments = [raw, ...cleaned.split("```")];
  for (const segment of segments) {
    const start = segment.indexOf("{");
    const end = segment.lastIndexOf("}");
    if (start === -1 || end <= start) continue;
    try {
      return JSON.parse(segment.slice(start, end + 1));
    } catch {
      /* 试下一段 */
    }
  }
  return null;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * 规划结果归一化：把模型的任意输出夹到合法区间。
 * 纯函数，便于单测；模型乱填（负数、超大值、字符串）都不会突破上下限。
 */
export function normalizePlannerOutput(parsed: any, bounds: PlannerBounds): PlannerOutput {
  const quota = clampInt(parsed?.quota, 1, bounds.maxQuota, 1);
  const maxLines = clampInt(parsed?.maxLines, 1, 12, 6);
  const maxParagraphs = clampInt(parsed?.maxParagraphs, 1, 4, 2);
  const heat = clampInt(parsed?.heat, 0, 10, 5);
  const minMinutes = bounds.minGapMinutes;
  const maxMinutes = bounds.maxGapHours * 60;
  // 缺省值取中间值：既不是最急也不是最拖。
  const nextInMinutes = clampInt(
    parsed?.nextInMinutes,
    minMinutes,
    Math.max(minMinutes, maxMinutes),
    Math.min(maxMinutes, Math.max(minMinutes, 120)),
  );
  const reason = String(parsed?.reason ?? "").trim().slice(0, 120);
  return { nextInMinutes, quota, maxLines, maxParagraphs, heat, reason };
}

/** 取最近 N 小时与该用户的聊天流水，渲染为带时间戳的对话文本。 */
export function recentChatLines(personaId: string, userId: string, windowHours: number, now = Date.now()): string {
  const since = now - Math.max(1, windowHours) * HOUR;
  const rows = logRepo.allMessagesBetween(personaId, userId, since, now + 1);
  if (!rows.length) return "";
  // 只保留最近 120 条，避免长窗口把 prompt 撑爆。
  const limited = rows.length > 120 ? rows.slice(-120) : rows;
  const tz = settingsService.get().timezone;
  return limited
    .map((r: any) => {
      const who = r.direction === "in" ? "用户" : "角色";
      const at = new Date(r.created_at);
      const hhmm = new Intl.DateTimeFormat("zh-CN", {
        timeZone: tz === "server" ? undefined : tz,
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(at);
      return `[${hhmm}] ${who}: ${r.content}`;
    })
    .join("\n");
}

/** 简单的热度指标：最近窗口内的消息数、用户消息数、平均回复间隔（毫秒）。 */
export interface ChatStats {
  messages: number;
  userMessages: number;
  avgGapMs: number | null;
  lastUserAt: number | null;
}

export function chatStats(personaId: string, userId: string, windowHours: number, now = Date.now()): ChatStats {
  const since = now - Math.max(1, windowHours) * HOUR;
  const rows = logRepo.allMessagesBetween(personaId, userId, since, now + 1);
  let userMessages = 0;
  let lastUserAt: number | null = null;
  let gapSum = 0;
  let gapCount = 0;
  let prevAt: number | null = null;
  for (const r of rows as any[]) {
    if (r.direction === "in") {
      userMessages++;
      lastUserAt = r.created_at;
      if (prevAt !== null) {
        gapSum += r.created_at - prevAt;
        gapCount++;
      }
      prevAt = r.created_at;
    }
  }
  return {
    messages: rows.length,
    userMessages,
    avgGapMs: gapCount ? Math.round(gapSum / gapCount) : null,
    lastUserAt,
  };
}

export interface PlanOutcome {
  planned: boolean;
  plan?: ProactivePlan;
  reason?: string;
}

/**
 * 为一个 (角色, 用户) 生成主动消息规划。
 *
 * 会先丢弃该用户剩余的待发行（一次只保留最新规划），再插入 quota 行：
 * 第一行落在 nextAt，后续行按「间隔递减」铺开（热度越高越密集），
 * 保证同一轮的多条消息不会瞬间连发。
 */
export async function planProactiveForUser(
  persona: Persona,
  userId: string,
  bot: Bot,
  opts: { force?: boolean; now?: number } = {},
): Promise<PlanOutcome> {
  const settings = settingsService.get();
  if (!settings.proactiveSmartPlanEnabled && !opts.force) return { planned: false, reason: "智能规划未开启" };
  if (!bot.proactiveEnabled && !opts.force) return { planned: false, reason: "该 Bot 未启用主动消息" };

  const now = opts.now ?? systemClock.now();
  const bounds = plannerBounds();
  const profile = profileRepo.ensure(persona.id, userId);
  // 刚规划过就不重复烧 token（force 供后台按钮使用）。
  if (!opts.force && profile.proactivePlan && now - profile.proactivePlan.plannedAt < 30 * 60 * 1000) {
    return { planned: false, reason: "30 分钟内已规划过", plan: profile.proactivePlan };
  }

  const windowHours = Math.max(1, settings.proactivePlanWindowHours);
  const transcript = recentChatLines(persona.id, userId, windowHours, now);
  if (!transcript.trim()) return { planned: false, reason: "近期没有聊天记录" };
  const stats = chatStats(persona.id, userId, windowHours, now);

  const identityBits = [
    `角色：${persona.name}`,
    persona.description ? `角色简介：${persona.description}` : "",
    `用户标识：${userId}`,
    `最近 ${windowHours} 小时消息数：${stats.messages}，用户消息数：${stats.userMessages}`,
    stats.avgGapMs !== null ? `用户平均回复间隔：${Math.round(stats.avgGapMs / 60_000)} 分钟` : "",
    stats.lastUserAt ? `用户最后一条消息在 ${Math.round((now - stats.lastUserAt) / 60_000)} 分钟前` : "",
    `MIN_GAP_MINUTES=${bounds.minGapMinutes}`,
    `MAX_GAP_HOURS=${bounds.maxGapHours}`,
    `MAX_QUOTA=${bounds.maxQuota}`,
  ].filter(Boolean);

  const messages = [
    { role: "system" as const, content: PLANNER_SYSTEM },
    {
      role: "user" as const,
      content: [
        timeContextLine(settings.timezone),
        identityBits.join("\n"),
        `【最近聊天记录】\n${transcript}`,
      ].join("\n\n"),
    },
  ];

  try {
    const { provider, model } = resolveProviderForPersona(persona);
    const result = await provider.chat(messages, { temperature: 0.4, maxTokens: 500 });
    const parsed = extractPlannerJson(result.content);
    if (!parsed) {
      logger.warn({ personaId: persona.id, userId }, "proactive planner returned non-JSON output");
      return { planned: false, reason: "模型输出不是合法 JSON" };
    }
    const out = normalizePlannerOutput(parsed, bounds);
    const plan: ProactivePlan = {
      nextAt: now + out.nextInMinutes * 60 * 1000,
      heat: out.heat,
      quota: out.quota,
      maxParagraphs: out.maxParagraphs,
      maxLines: out.maxLines,
      reason: out.reason,
      plannedAt: now,
    };

    // 一次只保留最新规划：先清空该用户的待发行，再按配额铺开。
    proactivePlanRepo.dropPendingForUser(persona.id, userId);
    profileRepo.savePlan(persona.id, userId, plan);
    for (let i = 0; i < out.quota; i++) {
      // 第 i 条（0 基）在第 i 个间隔之后：间隔随序号缩短但不低于最小间隔，避免连发。
      const gapMinutes = Math.max(bounds.minGapMinutes, Math.round(out.nextInMinutes * (i === 0 ? 1 : 1 / (i + 0.5))));
      proactivePlanRepo.insert({
        personaId: persona.id,
        botId: bot.id,
        userId,
        dueAt: now + i * gapMinutes * 60 * 1000 + (i === 0 ? 0 : bounds.minGapMinutes * 60 * 1000),
        kind: i === 0 ? "revisit" : "followup",
        quotaIndex: i + 1,
        quotaTotal: out.quota,
        maxParagraphs: out.maxParagraphs,
        maxLines: out.maxLines,
        heat: out.heat,
        reason: out.reason,
      });
    }

    sysLog.info(
      "proactive",
      "主动消息规划完成",
      { personaId: persona.id, botId: bot.id, userId },
      {
        model: model?.modelId ?? null,
        nextInMinutes: out.nextInMinutes,
        quota: out.quota,
        maxLines: out.maxLines,
        maxParagraphs: out.maxParagraphs,
        heat: out.heat,
        reason: out.reason,
      },
    );
    return { planned: true, plan };
  } catch (err) {
    logger.warn({ personaId: persona.id, userId, err: (err as Error).message }, "proactive planning failed");
    return { planned: false, reason: (err as Error).message };
  }
}

/**
 * 批量规划：为每个「有近期对话、且 Bot 启用了主动消息」的用户重新规划。
 * 供每日定时任务与后台「重新规划」按钮调用。
 */
export interface PlanBatchResult {
  planned: number;
  skipped: number;
  failed: number;
  details: { persona: string; userId: string; planned: boolean; reason?: string; nextAt?: number }[];
}

export async function planProactiveForAll(opts: { force?: boolean; windowHours?: number } = {}): Promise<PlanBatchResult> {
  const settings = settingsService.get();
  const windowHours = opts.windowHours ?? Math.max(1, settings.proactivePlanWindowHours);
  const result: PlanBatchResult = { planned: 0, skipped: 0, failed: 0, details: [] };
  const now = systemClock.now();

  for (const bot of botRepo.listEnabled().filter((b) => b.proactiveEnabled)) {
    const persona = bot.personaId ? personaRepo.find(bot.personaId) : null;
    if (!persona || !persona.enabled) continue;
    for (const profile of profileRepo.listByPersona(persona.id)) {
      // 只看最近窗口内有过对话的用户，避免给沉默用户也排主动消息。
      const stats = chatStats(persona.id, profile.userId, windowHours, now);
      if (!stats.messages) {
        result.skipped++;
        continue;
      }
      const outcome = await planProactiveForUser(persona, profile.userId, bot, { force: opts.force, now });
      if (outcome.planned) {
        result.planned++;
        result.details.push({ persona: persona.name, userId: profile.userId, planned: true, nextAt: outcome.plan?.nextAt });
      } else {
        result.skipped++;
        result.details.push({ persona: persona.name, userId: profile.userId, planned: false, reason: outcome.reason });
      }
      // 频控：规划也是模型调用，逐用户之间稍微退让。
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  return result;
}

/** 用户回复后：丢弃剩余待发行并让下一次规划从新对话重新开始。 */
export function onUserRepliedResetPlanning(personaId: string, userId: string): void {
  proactivePlanRepo.dropPendingForUser(personaId, userId);
  const profile = profileRepo.find(personaId, userId);
  if (profile && (profile.proactivePlan || profile.proactiveQuota)) profileRepo.clearPlan(personaId, userId);
}

export const proactivePlanner = { planProactiveForUser, planProactiveForAll, onUserRepliedResetPlanning, plannerBounds };
