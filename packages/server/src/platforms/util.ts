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
