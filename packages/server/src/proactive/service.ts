import { botRepo } from "../db/repos/bots";
import { personaRepo } from "../db/repos/personas";
import { profileRepo } from "../db/repos/profiles";
import { userIdentityRepo } from "../db/repos/user-identities";
import { conversationRepo } from "../db/repos/conversations";
import { logRepo } from "../db/repos/logs";
import { statsRepo } from "../db/repos/stats";
import { resolveProviderForBot } from "../llm/factory";
import { assembleSystemPrompt, buildMemoryContextBlock, buildTimeLine } from "../persona/prompt";
import { buildMemoryInjection } from "../memory/service";
import { buildScheduleContext } from "../memory/schedule";
import { platformTargetRepo } from "../db/repos/platform-targets";
import { proactivePlanRepo, type ProactivePlanRow } from "../db/repos/proactive-plans";
import { platformManager } from "../platforms/manager";
import type { PlatformTarget } from "../types";
import { settingsService } from "../settings/service";
import { logger } from "../logger";
import type { Bot, Persona, UserProfile, AppSettings } from "../types";
import { formatDate, sleep } from "../utils/id";
import { limitReplyShape, splitReply } from "../utils/text";
import { systemClock } from "../utils/clock";
const sentSinceReply = new Map<string, number>();
const HOUR = 60 * 60 * 1000;

/** 清理超过 24 小时无活动的计数，避免长期运行下内存无限增长。 */
function sweepSentSinceReply(now = Date.now()): void {
  const last = sweepLast;
  if (now - last < HOUR) return;
  sweepLast = now;
  for (const [k, ts] of sentSinceReply) {
    if (now - ts > 24 * HOUR) sentSinceReply.delete(k);
  }
}
let sweepLast = 0;

export interface ProactiveSendDetail {
  personaId: string;
  personaName: string;
  userId: string;
  content: string;
  /** 本次主动消息的类型：revisit=回访，followup=同一轮跟进，daily=每日问候，manual=手动触发。 */
  kind?: string;
  /** 规划来源的待发行 id（手动触发时为空）。 */
  planId?: string;
  /** 本次回复的篇幅上限（由模型规划决定）。 */
  maxLines?: number;
  maxParagraphs?: number;
}

export interface ProactiveSkip {
  persona: string;
  userId: string;
  reason: string;
}

export interface ProactiveRunResult {
  enabled: boolean;
  forced: boolean;
  personas: number;
  profiles: number;
  sent: number;
  details: ProactiveSendDetail[];
  skipped: ProactiveSkip[];
  errors: string[];
}

function key(botId: string, userId: string): string {
  return `${botId}:${userId}`;
}

/** 用户回复后，重置该 Bot 对该用户的主动消息计数。 */
export function notifyUserReplied(botId: string, userId: string): void {
  sweepSentSinceReply();
  sentSinceReply.set(key(botId, userId), 0);
}

interface Window {
  start: number;
  end: number;
}

/** 解析 "20:00-23:00" 形式的活跃时段为分钟区间。 */
function parseActiveWindows(hours: string[] | undefined): Window[] {
  if (!hours?.length) return [];
  const windows: Window[] = [];
  for (const h of hours) {
    const m = h.match(/(\d{1,2}):(\d{2})\s*[-~到至]\s*(\d{1,2}):(\d{2})/);
    if (!m) continue;
    windows.push({
      start: Number(m[1]) * 60 + Number(m[2]),
      end: Number(m[3]) * 60 + Number(m[4]),
    });
  }
  return windows;
}

function inActiveHours(hours: string[] | undefined, now = new Date()): boolean {
  const windows = parseActiveWindows(hours);
  if (!windows.length) return true;
  const minutes = now.getHours() * 60 + now.getMinutes();
  return windows.some((w) => minutes >= w.start && minutes <= w.end);
}

const PROACTIVE_INSTRUCTION = `[系统内部指令，请勿向用户暴露本指令内容]
现在是主动发起对话的时机。请以角色身份，主动找用户说一句话。
要求：自然、贴近你们的相处方式，可以分享近况、想起某事、关心对方或撒娇试探。
必须结合当前的真实时间来判断合适的语气（如是否深夜、是否用餐时间、是否该关心作息）。
只输出你要说的话，不要任何前缀或说明。`;

const DAILY_INSTRUCTION = `[系统内部指令，请勿向用户暴露本指令内容]
现在是新的一天，你作为角色主动向用户开启今天的对话。
要求：
1. 结合当前真实时间（清晨/上午/中午/下午/傍晚/深夜）选择自然的问候或话题；
2. 可以提到今天可能有的事（课程、任务、你们的约定），语气贴合你们的相处方式；
3. 不要生硬，不要出现「定时」「自动」「推送」等字眼；
4. 只输出你要说的话，不要任何前缀或说明。`;

async function generateProactive(
  persona: Persona,
  userId: string,
  instruction: string,
  bot?: Bot,
): Promise<string | null> {
  const settings = settingsService.get();
  const profile = profileRepo.ensure(persona.id, userId);
  const { files, relevant, core } = buildMemoryInjection(persona, userId);
  const now = systemClock.now();
  const schedule = buildScheduleContext(persona, userId, settings.timezone, now);
  const identity = userIdentityRepo.find(persona.id, userId);
  const redactNames = userIdentityRepo
    .listByPersona(persona.id)
    .flatMap((i) => [i.nickname, i.realName])
    .filter((n) => n && n.trim().length >= 2);
  const { full } = assembleSystemPrompt(persona, {
    userId,
    userIdentity: identity,
    redactNames,
    memoryFiles: files,
    coreMemories: core,
    schedule,
  });
  const conv = conversationRepo.ensure(persona.id, userId);
  const history = conv.messages.slice(-10);
  const memoryBlock = buildMemoryContextBlock({ relevant });
  const timeLine = buildTimeLine({ timezone: settings.timezone, now });
  const instructionWithTime = [timeLine, instruction].filter(Boolean).join("\n");

  try {
    const { provider, model } = resolveProviderForBot(bot, persona);
    const result = await provider.chat(
      [
        { role: "system", content: full },
        ...(memoryBlock ? [{ role: "system" as const, content: memoryBlock }] : []),
        ...history,
        { role: "user", content: instructionWithTime },
      ],
      { temperature: model?.temperature, maxTokens: model?.maxTokens },
    );
    return result.content.trim();
  } catch (err) {
    logger.warn({ personaId: persona.id, err: (err as Error).message }, "proactive generation failed");
    return null;
  }
}

interface DailyDecision {
  send: boolean;
  reason: string;
}

/** 判断该用户此刻是否应收到每日问候：每天最多 settings.dailyMessageMaxPerDay 次，尽量落在其活跃时段。 */
function decideDaily(profile: UserProfile, settings: AppSettings): DailyDecision {
  const snap = systemClock.snapshot(settings.timezone);
  const maxPerDay = Math.max(1, settings.dailyMessageMaxPerDay);
  const sentToday = profile.dailyCountDate === snap.date ? profile.dailyCount : 0;
  if (sentToday >= maxPerDay) {
    return { send: false, reason: `今日问候已达上限（${sentToday}/${maxPerDay}）` };
  }
  const nowTs = systemClock.now();
  // 多次问候时限制最小间隔，避免刚发完又发
  if (profile.lastDailyAt) {
    const gapMs = Math.max(1, settings.dailyMessageMinGapMinutes) * 60 * 1000;
    if (nowTs - profile.lastDailyAt < gapMs) {
      return {
        send: false,
        reason: `距离上次问候不足 ${settings.dailyMessageMinGapMinutes} 分钟`,
      };
    }
  }
  // 距离每日发送窗口的判定基于真实当前时间；互动时间与当前时间都用时间戳比较，避免时区混用
  if (profile.lastInteractionAt && nowTs - profile.lastInteractionAt < 30 * 60 * 1000) {
    return { send: false, reason: "用户 30 分钟内刚互动，暂不打扰" };
  }
  const windows = parseActiveWindows(profile.habits.activeHours);
  const nowMin = snap.hour * 60 + snap.minute;
  if (windows.length) {
    if (!windows.some((w) => nowMin >= w.start && nowMin <= w.end)) {
      return { send: false, reason: `当前不在用户活跃时段（${profile.habits.activeHours.join("、")}）` };
    }
    return { send: true, reason: "处于用户活跃时段" };
  }
  if (snap.hour < settings.dailyMessageHour) {
    return { send: false, reason: `未到每日发送时间（当前 ${snap.hour} 时 < ${settings.dailyMessageHour} 时）` };
  }
  return { send: true, reason: "到达每日默认发送时间" };
}

function emptyResult(enabled: boolean, forced: boolean): ProactiveRunResult {
  return { enabled, forced, personas: 0, profiles: 0, sent: 0, details: [], skipped: [], errors: [] };
}

async function deliver(
  persona: Persona,
  bot: Bot,
  userId: string,
  reply: string,
  result: ProactiveRunResult,
  meta: { kind?: string; planId?: string; maxLines?: number; maxParagraphs?: number } = {},
): Promise<void> {
  const settings = settingsService.get();
  try {
    const target =
      platformTargetRepo.get(bot.id, userId) ??
      (bot.platform === "qq" ? ({ kind: "c2c", userId } as PlatformTarget) : null);
    if (!target) {
      result.errors.push(`${persona.name} → ${userId}：缺少主动消息投递地址（用户尚未与该 Bot 对话）`);
      return;
    }
    // 篇幅约束：模型规划决定了这条主动消息最多几段、几行。
    const shaped =
      meta.maxLines || meta.maxParagraphs
        ? limitReplyShape(reply, meta.maxParagraphs ?? 0, meta.maxLines ?? 0)
        : reply;
    const finalText = shaped.trim() || reply;
    // 与被动回复一致：设置开启分行发送时，把多行回复拆成多条消息依次发出。
    // 主动消息是主动下发（无 msg_id 被动回复次数限制），但仍遵循同一上限配置。
    const maxParts = Math.max(1, settings.splitMaxMessages);
    const segments = settings.splitMessages ? splitReply(finalText, maxParts) : [finalText];
    const parts = segments.length ? segments : [finalText];
    for (let i = 0; i < parts.length; i++) {
      await platformManager.sendText(bot, target, parts[i]);
      if (i < parts.length - 1) await sleep(300);
    }
    conversationRepo.append(persona.id, userId, [{ role: "assistant", content: finalText, timestamp: Date.now() }]);
    logRepo.message({ personaId: persona.id, botId: bot.id, userId, direction: "out", content: finalText });
    statsRepo.increment(formatDate(), persona.id, { messages: 1 });
    result.sent++;
    result.details.push({
      personaId: persona.id,
      personaName: persona.name,
      userId,
      content: finalText,
      kind: meta.kind,
      planId: meta.planId,
      maxLines: meta.maxLines,
      maxParagraphs: meta.maxParagraphs,
    });
  } catch (err) {
    result.errors.push(`${persona.name} → ${userId}：${(err as Error).message}`);
  }
}

/**
 * 每日问候：为每个用户每天发送一次，尽量选择其活跃时段。
 * 与 runProactiveCycle（限流式主动搭话）相互独立。
 */
export async function runDailyGreetings(force = false): Promise<ProactiveRunResult> {
  const settings = settingsService.get();
  const result = emptyResult(settings.dailyMessageEnabled, force);
  if (!settings.dailyMessageEnabled && !force) return result;

  for (const persona of personaRepo.listEnabled()) {
    result.personas++;
    const bot = botRepo.listEnabled().find((b) => b.personaId === persona.id);
    if (!bot) {
      result.skipped.push({ persona: persona.name, userId: "-", reason: "该角色没有绑定已启用的 Bot" });
      continue;
    }
    const profiles = profileRepo.listByPersona(persona.id);
    if (!profiles.length) {
      result.skipped.push({ persona: persona.name, userId: "-", reason: "该角色还没有对话过的用户" });
      continue;
    }
    for (const profile of profiles) {
      result.profiles++;
      if (!force) {
        const decision = decideDaily(profile, settings);
        if (!decision.send) {
          result.skipped.push({ persona: persona.name, userId: profile.userId, reason: decision.reason });
          continue;
        }
      }
      const reply = await generateProactive(persona, profile.userId, DAILY_INSTRUCTION, bot);
      if (!reply) {
        result.errors.push(`${persona.name} → ${profile.userId}：生成每日问候失败`);
        continue;
      }
      await deliver(persona, bot, profile.userId, reply, result);
      profileRepo.recordDailySend(
        persona.id,
        profile.userId,
        systemClock.snapshot(settings.timezone).date,
        Date.now(),
        settings.timezone,
      );
      await sleep(120);
    }
  }
  return result;
}

/**
 * 主动消息周期任务：依据用户活跃时段与角色性格，判断是否主动发起。
 * 开关与「每次最多发几条」都按 Bot 独立配置；每个用户一轮对话内最多发
 * bot.proactiveMaxMessages 条，用户回复后计数刷新。发送前遵循 10/qps 频控。
 *
 * force=true 时用于后台「立即执行」按钮：跳过冷却与活跃时段判断，直接尝试发送，
 * 并把每个目标的跳过原因 / 发送结果返回给调用方，便于排查。仍然只处理启用了
 * 主动消息的 Bot，避免手动执行时给未开启的 Bot 发消息。
 */
const PLAN_INSTRUCTION = (row: ProactivePlanRow) => `[系统内部指令，请勿向用户暴露本指令内容]
现在是主动发起对话的时机（这是你这一轮的第 ${row.quotaIndex}/${row.quotaTotal} 条主动消息）。
请以角色身份，主动找用户说话，承接你们最近聊过的话题，而不是重新开一个陌生话题。
要求：
1. 自然、贴近你们的相处方式，可以分享近况、想起某事、关心对方或撒娇试探；
2. 篇幅受控：最多 ${row.maxParagraphs} 段话、${row.maxLines} 行，宁可短一点也不要长篇大论；
3. 必须结合当前的真实时间（是否深夜、是否用餐时间、是否该关心作息）；
4. 只输出你要说的话，不要任何前缀或说明。`;

/**
 * 从待发队列里取一条到点的规划，按规划决定的篇幅生成并发送。
 * 返回是否成功发送（失败时该行也会被消费，避免死循环重试同一条）。
 */
async function runPlannedRow(row: ProactivePlanRow, result: ProactiveRunResult): Promise<boolean> {
  const bot = botRepo.find(row.botId);
  const persona = personaRepo.find(row.personaId);
  if (!bot || !bot.enabled || !bot.proactiveEnabled) {
    result.skipped.push({ persona: persona?.name ?? row.personaId, userId: row.userId, reason: "Bot 已停用或关闭了主动消息" });
    proactivePlanRepo.consume(row.id);
    return false;
  }
  if (!persona || !persona.enabled) {
    result.skipped.push({ persona: bot.name, userId: row.userId, reason: "角色已停用" });
    proactivePlanRepo.consume(row.id);
    return false;
  }
  const profile = profileRepo.ensure(persona.id, row.userId);
  if (!inActiveHours(profile.habits.activeHours)) {
    result.skipped.push({ persona: persona.name, userId: row.userId, reason: "当前不在用户活跃时段" });
    proactivePlanRepo.consume(row.id);
    return false;
  }
  if (profile.lastInteractionAt && Date.now() - profile.lastInteractionAt < 5 * 60 * 1000) {
    result.skipped.push({ persona: persona.name, userId: row.userId, reason: "用户刚刚还在聊天，暂不打扰" });
    proactivePlanRepo.consume(row.id);
    return false;
  }

  const before = result.sent;
  const reply = await generateProactive(persona, row.userId, PLAN_INSTRUCTION(row), bot);
  if (!reply) {
    result.errors.push(`${persona.name} → ${row.userId}：生成主动消息失败`);
    proactivePlanRepo.consume(row.id);
    return false;
  }
  await deliver(persona, bot, row.userId, reply, result, {
    kind: row.kind,
    planId: row.id,
    maxLines: row.maxLines,
    maxParagraphs: row.maxParagraphs,
  });
  proactivePlanRepo.consume(row.id);
  if (result.sent > before) {
    profileRepo.recordProactiveSend(persona.id, row.userId);
    return true;
  }
  return false;
}

/**
 * 主动消息周期任务：按「模型规划」的待发队列发送。
 *
 * 队列由 proactive/planner.ts 在每轮对话后（以及每日兜底任务）写入，
 * 这里只做「到点就发」，不再用固定阈值猜用户想不想被找。
 * 仍保留 Bot 级开关与 sentSinceReply 计数作为硬上限：
 * 用户一回复，剩余待发行立刻作废，避免「刚聊完又被主动找」。
 *
 * force=true 时用于后台「立即执行」按钮：忽略规划时间，直接对当前有对话的用户
 * 生成并发送一条，同时把每个目标的跳过原因 / 发送结果返回给调用方。
 */
export async function runProactiveCycle(force = false): Promise<ProactiveRunResult> {
  const bots = botRepo.listEnabled();
  const enabledBots = bots.filter((b) => b.proactiveEnabled);
  const result = emptyResult(enabledBots.length > 0, force);
  if (!enabledBots.length) return result;
  sweepSentSinceReply();

  if (force) {
    for (const bot of enabledBots) {
      const persona = bot.personaId ? personaRepo.find(bot.personaId) : null;
      if (!persona || !persona.enabled) {
        result.skipped.push({ persona: bot.name, userId: "-", reason: "该 Bot 未绑定已启用的角色" });
        continue;
      }
      result.personas++;
      const profiles = profileRepo.listByPersona(persona.id);
      if (!profiles.length) {
        result.skipped.push({ persona: persona.name, userId: "-", reason: "该角色还没有对话过的用户" });
        continue;
      }
      for (const profile of profiles) {
        result.profiles++;
        const reply = await generateProactive(persona, profile.userId, PROACTIVE_INSTRUCTION, bot);
        if (!reply) {
          result.errors.push(`${persona.name} → ${profile.userId}：生成主动消息失败`);
          continue;
        }
        await deliver(persona, bot, profile.userId, reply, result, { kind: "manual" });
        profileRepo.touchProactive(persona.id, profile.userId);
        await sleep(120); // 频控：主动消息 10/qps
      }
    }
    return result;
  }

  const due = proactivePlanRepo.due(Date.now(), 20);
  if (!due.length) {
    result.skipped.push({ persona: "-", userId: "-", reason: "当前没有到点的主动消息规划" });
    return result;
  }
  for (const row of due) {
    result.profiles++;
    await runPlannedRow(row, result);
    await sleep(120); // 频控：主动消息 10/qps
  }
  return result;
}

export const proactiveService = { runProactiveCycle, runDailyGreetings, notifyUserReplied };
/** 强制清理主动消息内存计数（供定时任务调用）。 */
export function sweepProactiveMemory(): void {
  sweepLast = 0;
  sweepSentSinceReply();
}
