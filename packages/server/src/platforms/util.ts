import type { PlatformTarget } from "../types";

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 按平台单条消息上限切分文本，优先在换行处断开。 */
export function splitMessage(text: string, max: number): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= max) return [clean];
  const parts: string[] = [];
  let rest = clean;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = max;
    const head = rest.slice(0, cut).trim();
    if (head) parts.push(head);
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

export function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

/** 入站事件没有显式 target 时的兜底：尽量还原一个可投递地址。 */
export function fallbackTarget(event: {
  type: PlatformTarget["kind"];
  authorId: string;
  groupOpenid?: string;
  guildId?: string;
  channelId?: string;
}): PlatformTarget {
  if (event.type === "c2c") return { kind: "c2c", userId: event.authorId, chatId: event.channelId ?? event.authorId };
  if (event.type === "group") {
    return {
      kind: "group",
      groupId: event.groupOpenid,
      chatId: event.groupOpenid,
      channelId: event.channelId,
    };
  }
  return { kind: event.type, guildId: event.guildId, channelId: event.channelId };
}

/**
 * 入站回调的短窗口去重（进程内，够用于重放与平台重复投递）。
 *
 * 钉钉与飞书共用这一份结构：签名/加密只能证明「报文来自平台」，不能证明「不是旧报文」。
 * key 统一为 `${botId}:${msgId}`，窗口 10 分钟，超限时先清过期、再整体重置避免无限增长。
 */
const DEDUP_TTL_MS = 10 * 60 * 1000;
const DEDUP_MAX_ENTRIES = 5000;
const seenMessages = new Map<string, number>();

/** 记录并判断是否首次见到该消息；返回 false 表示窗口内重复（应丢弃）。 */
export function rememberInboundMessage(botId: string, msgId: string): boolean {
  const now = Date.now();
  if (seenMessages.size > DEDUP_MAX_ENTRIES) {
    for (const [k, exp] of seenMessages) if (exp <= now) seenMessages.delete(k);
    if (seenMessages.size > DEDUP_MAX_ENTRIES) seenMessages.clear();
  }
  const key = `${botId}:${msgId}`;
  const exp = seenMessages.get(key);
  if (exp !== undefined && exp > now) return false;
  seenMessages.set(key, now + DEDUP_TTL_MS);
  return true;
}

/** 仅供测试：清空去重窗口。 */
export function clearInboundDedup(): void {
  seenMessages.clear();
}
