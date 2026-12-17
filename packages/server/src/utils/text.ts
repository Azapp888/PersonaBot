/**
 * 把模型的多行回复拆分为多条消息。
 * - 按换行拆分，去除空白行；
 * - 若分片数超过 maxParts，则把超出部分合并进最后一条，避免超出 QQ 被动回复次数上限。
 */
export function splitReply(text: string, maxParts: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const parts = trimmed
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (parts.length <= 1) return [trimmed];

  const limit = Math.max(1, Math.floor(maxParts));
  if (parts.length <= limit) return parts;

  const head = parts.slice(0, limit - 1);
  const tail = parts.slice(limit - 1).join("\n");
  return [...head, tail];
}

/**
 * 按「最多几段话、最多几行话」约束一条回复的形状。
 *
 * 主动消息的篇幅是模型自己决定的（ProactivePlan.maxParagraphs / maxLines），
 * 这里负责兜底：先按空行切段并截断段数，再按行截断总行数，
 * 截断时在末尾保留原句，不硬切半个字。
 *
 * 参数非法（<=0 / NaN）时视为不限制。
 */
export function limitReplyShape(text: string, maxParagraphs: number, maxLines: number): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const paraLimit = Number.isFinite(maxParagraphs) ? Math.floor(maxParagraphs) : 0;
  const lineLimit = Number.isFinite(maxLines) ? Math.floor(maxLines) : 0;

  // 段：连续非空行构成一段，空行分隔。
  let paragraphs: string[] = [];
  for (const block of trimmed.split(/\n\s*\n/)) {
    const lines = block.split("\n").filter((l) => l.trim().length > 0);
    if (lines.length) paragraphs.push(lines.join("\n"));
  }
  if (!paragraphs.length) paragraphs = [trimmed];
  if (paraLimit > 0 && paragraphs.length > paraLimit) {
    paragraphs = paragraphs.slice(0, paraLimit);
    // 截断后补一个省略号，避免句子突然断在半截。
    const last = paragraphs[paraLimit - 1];
    paragraphs[paraLimit - 1] = /[。！？!?…~～.]$/.test(last) ? last : `${last}…`;
  }

  let result = paragraphs.join("\n\n");
  if (lineLimit > 0) {
    const lines = result.split("\n");
    if (lines.length > lineLimit) {
      const kept = lines.slice(0, lineLimit);
      const last = kept[lineLimit - 1];
      kept[lineLimit - 1] = /[。！？!?…~～.]$/.test(last) ? last : `${last}…`;
      result = kept.join("\n");
    }
  }
  return result.trim();
}

