const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export interface ClockSnapshot {
  now: number;
  iso: string;
  formatted: string;
  date: string;
  time: string;
  weekday: string;
  timezone: string;
  utcOffsetMinutes: number;
  hour: number;
  minute: number;
}

const DATE_TIME_FMT = (timeZone?: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone,
    // 注意：不要同时设置 hour12:false，部分 ICU 版本组合后午夜会返回 "24"
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

const WEEKDAY_FMT = (timeZone?: string) => new Intl.DateTimeFormat("zh-CN", { timeZone, weekday: "short" });

function pick(parts: Intl.DateTimeFormatPart[], type: string): string {
  return parts.find((p) => p.type === type)?.value ?? "";
}

/**
 * 归一化时区：特殊值 "server"/"system"/空 表示跟随服务器操作系统时区；
 * 其余按 IANA 时区名处理（如 Asia/Shanghai 表示北京时间）。
 */
function normalizeTz(timeZone?: string): string | undefined {
  if (!timeZone) return undefined;
  const t = timeZone.trim();
  if (!t || t === "server" || t === "system" || t === "local") return undefined;
  return t;
}

/**
 * 解析出可用于 process.env.TZ / cron 调度器的具体 IANA 时区名。
 * - "server"/"system"/"local"/空 → 返回服务器实际时区（IANA）；
 * - 合法 IANA 名 → 原样返回；
 * - 非法时区名 → 返回 undefined（调用方应回退为不指定，避免抛错崩溃）。
 *
 * node-cron 不认识 "server" 这类别名，必须用真实 IANA 名，否则会抛
 * `Invalid time zone specified` 导致调度器启动失败。
 */
export function resolveIanaTimezone(timeZone?: string): string | undefined {
  const normalized = normalizeTz(timeZone);
  if (!normalized) {
    const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return local || undefined;
  }
  try {
    // 触发一次格式化以校验时区名合法性
    new Intl.DateTimeFormat("en-US", { timeZone: normalized }).format(new Date());
    return normalized;
  } catch {
    return undefined;
  }
}

/**
 * 时区是否合法（交给 Intl 判定）。非法时区不该进入展示链路。
 * 与 routes/settings.ts 的校验共用同一判定，避免一处接受、一处回退。
 */
function tzValid(tz: string | undefined): boolean {
  if (!tz) return true;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function offsetMinutes(ts: number, timeZone?: string): number {
  // A-08：与 zoned() 保持同一回退口径。
  // 旧实现解析失败就 return 0，而 zoned() 会回退到服务器本地时区 →
  // 同一个响应里可能出现 timezone:"Asia/Shanghai" 却 utcOffsetMinutes:0 的自相矛盾。
  const requested = normalizeTz(timeZone);
  const tz = tzValid(requested) ? requested : undefined;
  try {
    const dtf = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" });
    const name = dtf.formatToParts(new Date(ts)).find((p) => p.type === "timeZoneName")?.value ?? "GMT";
    const m = /GMT([+-])(\d{1,2})(?::?(\d{2}))?/.exec(name);
    if (!m) return 0; // GMT+0（UTC）也匹配不到符号位，这里 0 是正确的
    return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0));
  } catch {
    return 0;
  }
}

/** 在指定 IANA 时区格式化时间；时区无效时回退到服务器本地时区。 */
function zoned(ts: number, timeZone?: string): { formatted: string; date: string; time: string; weekday: string; hour: number; minute: number; resolvedTz: string } {
  const d = new Date(ts);
  let tz = normalizeTz(timeZone);
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = DATE_TIME_FMT(tz).formatToParts(d);
  } catch {
    tz = undefined;
    parts = DATE_TIME_FMT(undefined).formatToParts(d);
  }
  const yyyy = pick(parts, "year");
  const mm = pick(parts, "month");
  const dd = pick(parts, "day");
  const hh = pick(parts, "hour");
  const mi = pick(parts, "minute");
  const ss = pick(parts, "second");
  const weekday = WEEKDAY_FMT(tz).format(d);
  const date = `${yyyy}-${mm}-${dd}`;
  const time = `${hh}:${mi}:${ss}`;
  return {
    formatted: `${date} ${time} ${weekday}`,
    date,
    time,
    weekday,
    hour: Number(hh),
    minute: Number(mi),
    resolvedTz: tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

function build(ts: number, timeZone?: string): ClockSnapshot {
  const z = zoned(ts, timeZone);
  return {
    now: ts,
    iso: new Date(ts).toISOString(),
    formatted: z.formatted,
    date: z.date,
    time: z.time,
    weekday: z.weekday,
    timezone: z.resolvedTz,
    utcOffsetMinutes: offsetMinutes(ts, timeZone),
    hour: z.hour,
    minute: z.minute,
  };
}

function offsetLabel(off: number): string {
  const sign = off >= 0 ? "+" : "-";
  const hh = String(Math.floor(Math.abs(off) / 60)).padStart(2, "0");
  const mm = String(Math.abs(off) % 60).padStart(2, "0");
  return `UTC${sign}${hh}:${mm}`;
}

/**
 * 生成一行"当前时间"上下文，供所有模型调用统一注入，
 * 保证每次推理都基于真实当前时间（而不是模型记忆或进程启动时间）。
 */
export function timeContextLine(timeZone?: string, ts: number = Date.now()): string {
  const s = build(ts, timeZone);
  return `当前时间：${s.formatted}（时区 ${s.timezone}，${offsetLabel(s.utcOffsetMinutes)}）`;
}

/**
 * 精确到分钟的"当前时间"上下文行。
 *
 * 用于注入 system prompt 末尾：秒级变化会让缓存前缀在每一轮都从变化处失效，
 * 归一化到分钟可让同一分钟内的多次请求前缀字节级一致，显著提高 prompt cache 命中。
 * 格式不含秒，且分钟为 00 时同样保留（避免格式抖动）。
 */
export function timeContextLineMinute(timeZone?: string, ts: number = Date.now()): string {
  const s = build(ts, timeZone);
  const minute = s.time.slice(0, 5);
  return `当前时间：${s.date} ${minute} ${s.weekday}（时区 ${s.timezone}，${offsetLabel(s.utcOffsetMinutes)}）`;
}

/**
 * 统一系统时钟。
 *
 * 每次调用都实时读取宿主机时间，不做任何缓存，确保每次请求（含网关消息）
 * 处理时拿到的都是「当前真实时间」，而不是进程启动时间或上一次的时间。
 * 支持按 IANA 时区格式化，避免在 UTC 容器中把时间注入成 UTC。
 */
export const systemClock = {
  now(): number {
    return Date.now();
  },
  snapshot(timeZone?: string): ClockSnapshot {
    return build(Date.now(), timeZone);
  },
  snapshotAt(ts: number, timeZone?: string): ClockSnapshot {
    return build(ts, timeZone);
  },
  format(ts: number = Date.now(), timeZone?: string): string {
    return zoned(ts, timeZone).formatted;
  },
};

/**
 * 在指定 IANA 时区把时间戳格式化成 `YYYY-MM-DD`。
 *
 * B-03：以前记忆窗口与 `sourceDate` 用的是 `utils/id.ts` 的 `formatDate()`，
 * 它取**进程本地时区**（由启动时设置的 TZ 决定）；而提示词报时用的是
 * `settings.timezone`。两者在「改了时区但没重启」时会对不上，日切也会错位。
 * 现在统一走这个函数，时区来源只有 settings 一个。
 */
export function formatDateIn(timeZone: string | undefined, ts: number = Date.now()): string {
  return zoned(ts, timeZone).date;
}

/**
 * 指定时区下「当天 00:00」对应的 UTC 毫秒时间戳。
 *
 * 先按该时区的偏移把时间搬成"本地墙钟"，取整到天，再搬回 UTC。
 * 注意：跨越夏令时切换的那一天，结果可能与真实本地午夜差 1 小时——这是无第三方
 * 时区库时的已知边界，对本项目的日切粒度（按天）不构成实际问题。
 */
export function startOfDayIn(timeZone: string | undefined, ts: number = Date.now()): number {
  const offset = offsetMinutes(ts, normalizeTz(timeZone));
  const localMs = ts + offset * 60_000;
  const localDayStart = Math.floor(localMs / 86_400_000) * 86_400_000;
  return localDayStart - offset * 60_000;
}

/** 指定时区下「ts 所在自然日的下一天 00:00」（左闭右开区间的右端）。 */
export function endOfDayIn(timeZone: string | undefined, ts: number = Date.now()): number {
  return startOfDayIn(timeZone, ts) + 86_400_000;
}
