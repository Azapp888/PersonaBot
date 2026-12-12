/**
 * 提供商级自定义请求头。
 *
 * 存储形态统一为 `Record<string, string>`（DB 里是一列 JSON 文本），
 * 发请求时与内置默认头合并：
 * - 值里的 `{{apiKey}}` 替换为解密后的 API Key（可用于 `x-api-key` 之类的鉴权头）；
 * - 自定义头优先于默认头（大小写不敏感），因此写了 `Authorization` 就覆盖默认的 `Bearer <key>`。
 */
export type HeaderMap = Record<string, string> | null | undefined;

export const API_KEY_PLACEHOLDER = "{{apiKey}}";

/** 把库里存的 JSON 文本解析成对象；坏数据 / 非对象一律当作空对象，只有字符串值生效。 */
export function parseHeaders(raw: unknown): Record<string, string> {
  let value: any = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [name, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[name] = v;
    else if (typeof v === "number" || typeof v === "boolean") out[name] = String(v);
  }
  return out;
}

/** 落库前的序列化：`{}` 表示「没有自定义头」。 */
export function serializeHeaders(input: HeaderMap): string {
  return JSON.stringify(parseHeaders(input));
}

/** 合并默认头与自定义头（含 `{{apiKey}}` 替换、自定义头覆盖同名默认头）。 */
export function mergeHeaders(
  defaults: Record<string, string>,
  custom: HeaderMap,
  apiKey = "",
): Record<string, string> {
  const out: Record<string, string> = { ...defaults };
  for (const [name, value] of Object.entries(parseHeaders(custom))) {
    const lower = name.toLowerCase();
    for (const key of Object.keys(out)) {
      if (key.toLowerCase() === lower) delete out[key];
    }
    out[name] = value.replaceAll(API_KEY_PLACEHOLDER, apiKey);
  }
  return out;
}
