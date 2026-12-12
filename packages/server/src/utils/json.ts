export function safeJsonParse<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== "string") return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function toJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export function truncate(text: string, max: number): string {
  if (!text) return "";
  return text.length <= max ? text : text.slice(0, max) + "...";
}

/**
 * 从模型输出里尽量抠出一段合法 JSON（容忍 ```json 围栏与前后解释性文字）。
 *
 * 模型经常「热情地」在 JSON 前后加一段说明或包一层代码围栏，裸 `JSON.parse` 必然失败的
 * 情况下，这个函数会依次尝试整段、围栏分段，取第一个 `{...}` 解析成功的结果。
 * 解析不出返回 null（调用方自行决定回退）。
 */
export function extractJson(raw: string): any | null {
  if (typeof raw !== "string" || !raw) return null;
  const cleaned = raw.replace(/```json/gi, "```");
  const segments = [raw, ...cleaned.split("```")];
  for (const segment of segments) {
    const start = segment.indexOf("{");
    const end = segment.lastIndexOf("}");
    if (start === -1 || end <= start) continue;
    try {
      return JSON.parse(segment.slice(start, end + 1));
    } catch {
      /* try next */
    }
  }
  return null;
}
