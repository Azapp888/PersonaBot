import { extname } from "node:path";
import type { ImageContentPart, QQAttachment } from "../types";
import { logger } from "../logger";
import { settingsService } from "../settings/service";
import { fetchPublic, isPrivateIPv4, isPrivateIPv6 } from "../utils/url";
import { imageLimitFor, toImageDataUrl, type ImageLimit, type SupportedImageMime } from "../llm/multimodal";
import { isQQImageAttachment, normalizeMediaUrl } from "../qq/capabilities";

/** 可直接按纯文本读取的扩展名白名单 */
const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "mdx", "json", "jsonc", "json5", "csv", "tsv", "log",
  "yaml", "yml", "xml", "html", "htm", "ini", "toml", "conf", "cfg", "env",
  "sql", "sh", "bash", "zsh", "py", "js", "mjs", "cjs", "ts", "tsx", "jsx",
  "java", "go", "rs", "c", "h", "cpp", "hpp", "cc", "cs", "php", "rb", "kt",
  "swift", "lua", "r", "m", "gradle", "properties", "bat", "ps1", "diff", "patch",
]);

const TEXT_MIME_PREFIXES = [
  "text/",
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/x-yaml",
  "application/yaml",
  "application/x-httpd-php",
  "application/sql",
];

const PER_FILE_CHARS = 6000;
const TOTAL_CHARS = 14000;

export interface ParsedFile {
  name: string;
  content: string;
  truncated: boolean;
}

export interface FileContextResult {
  files: ParsedFile[];
  skipped: { name: string; reason: string }[];
}

export function fileNameOf(att: QQAttachment, index: number): string {
  if (att.filename && att.filename.trim()) return att.filename.trim();
  const tail = att.url ? att.url.split("?")[0].split("/").pop() ?? "" : "";
  if (!tail) return `附件${index + 1}`;
  try {
    return decodeURIComponent(tail) || `附件${index + 1}`;
  } catch {
    // 文件名里出现裸 % 或截断的转义序列时 decodeURIComponent 会抛 URIError：
    // 这里退回原始尾段，避免整条消息的处理被一个畸形文件名带崩。
    return tail;
  }
}

function isTextLike(att: QQAttachment, name: string): boolean {
  const ext = extname(name).replace(/^\./, "").toLowerCase();
  if (ext && TEXT_EXTENSIONS.has(ext)) return true;
  const mime = (att.contentType ?? "").toLowerCase();
  if (!mime) return !!ext && TEXT_EXTENSIONS.has(ext);
  if (TEXT_MIME_PREFIXES.some((p) => mime.startsWith(p))) return true;
  // QQ 有时把文件统一标注为 "file"，此时完全依赖扩展名判断
  if (mime === "file" || mime === "application/octet-stream") return !!ext && TEXT_EXTENSIONS.has(ext);
  return false;
}

function looksBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 1024));
  let nulls = 0;
  for (const b of sample) if (b === 0) nulls++;
  return nulls > sample.length * 0.1;
}

/**
 * 私网判定只有一份实现（utils/url.ts），这里再导出是为了保持既有导入路径与测试可用。
 * 历史上这里与 utils/url.ts 各有一份副本，修了一份漏了另一份 —— 现在统一走同一逻辑。
 */
export { isPrivateIPv4, isPrivateIPv6 };

/** 允许的最大重定向跳数（每一跳都要重新做公网地址校验）。 */
// 跳数与「逐跳复检」的实现统一在 utils/url.ts 的 fetchPublic 里，attachments 直接复用。

/** 下载图片并转为 data:URL（base64），供多模态模型读取。 */
export async function downloadImageAsDataUrl(
  url: string,
  maxBytes: number,
  headers?: Record<string, string>,
): Promise<{ dataUrl: string; mediaType: SupportedImageMime }> {
  const target = normalizeMediaUrl(url);
  if (!target) throw new Error("缺少下载地址");
  const res = await fetchPublic(target, { timeoutMs: 15000, headers });
  if (!res.ok) throw new Error(`下载失败 ${res.status}`);
  const lenHeader = Number(res.headers.get("content-length") ?? "0");
  if (lenHeader && lenHeader > maxBytes) throw new Error(`图片过大（${Math.round(lenHeader / 1024)}KB）`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error(`图片过大（${Math.round(buf.length / 1024)}KB）`);
  // 以文件头为准：上游 Content-Type 可能缺失或标错（QQ 常给 application/octet-stream）。
  const { dataUrl, mediaType } = toImageDataUrl(buf);
  return { dataUrl, mediaType };
}

/**
 * 下载用户发来的图片（仅 contentType 为 image/* 或图片扩展名的附件），
 * 转为可注入多模态消息的 data:URL。非图片、格式不支持、超出厂商上限会被跳过。
 */
export async function buildImageParts(
  attachments: QQAttachment[] | undefined,
  limit: ImageLimit = imageLimitFor("custom"),
): Promise<{ parts: ImageContentPart[]; skipped: { name: string; reason: string }[] }> {
  const parts: ImageContentPart[] = [];
  const skipped: { name: string; reason: string }[] = [];
  if (!attachments?.length) return { parts, skipped };
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i];
    const name = fileNameOf(att, i);
    if (!att.url || !isQQImageAttachment(att)) continue;
    try {
      const { dataUrl, mediaType } = await downloadImageAsDataUrl(att.url, limit.maxBytes, att.headers);
      if (!limit.mimes.includes(mediaType)) {
        throw new Error(`当前模型不支持 ${mediaType}（支持：${limit.mimes.join(" / ")}）`);
      }
      parts.push({ type: "image_url", image_url: { url: dataUrl, detail: "auto" } });
    } catch (err) {
      const reason = (err as Error).message || "处理失败";
      logger.warn({ name, reason }, "image attachment parse failed");
      skipped.push({ name, reason });
    }
  }
  return { parts, skipped };
}

async function download(url: string, maxBytes: number, headers?: Record<string, string>): Promise<Buffer> {
  const target = normalizeMediaUrl(url);
  if (!target) throw new Error("缺少下载地址");
  const res = await fetchPublic(target, { timeoutMs: 15000, headers });
  if (!res.ok) throw new Error(`下载失败 ${res.status}`);
  const lenHeader = Number(res.headers.get("content-length") ?? "0");
  if (lenHeader && lenHeader > maxBytes) throw new Error(`文件过大（${Math.round(lenHeader / 1024)}KB）`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error(`文件过大（${Math.round(buf.length / 1024)}KB）`);
  return buf;
}

function decode(buf: Buffer): string {
  let text = buf.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

/**
 * 下载并解析用户发来的文本类文件（txt/md/json/csv/log/代码等），
 * 组装为可注入对话上下文的文本块。非文本/超大/下载失败会被跳过并给出原因。
 */
export async function buildFileContext(attachments: QQAttachment[] | undefined): Promise<FileContextResult> {
  const settings = settingsService.get();
  const result: FileContextResult = { files: [], skipped: [] };
  if (!settings.fileHandlingEnabled || !attachments?.length) return result;

  let remaining = TOTAL_CHARS;
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i];
    const name = fileNameOf(att, i);
    if (!att.url) {
      result.skipped.push({ name, reason: "缺少下载地址" });
      continue;
    }
    if (!isTextLike(att, name)) {
      result.skipped.push({ name, reason: "暂不支持该文件类型（仅支持文本类）" });
      continue;
    }
    if (remaining <= 0) {
      result.skipped.push({ name, reason: "已达本次文件内容上限" });
      continue;
    }
    try {
      const buf = await download(att.url, settings.fileMaxBytes, att.headers);
      if (looksBinary(buf)) {
        result.skipped.push({ name, reason: "疑似二进制文件，已跳过" });
        continue;
      }
      let content = decode(buf);
      const limit = Math.min(PER_FILE_CHARS, remaining);
      const truncated = content.length > limit;
      if (truncated) content = content.slice(0, limit);
      remaining -= content.length;
      result.files.push({ name, content, truncated });
    } catch (err) {
      const reason = (err as Error).message || "处理失败";
      logger.warn({ name, reason }, "attachment parse failed");
      result.skipped.push({ name, reason });
    }
  }
  return result;
}

/** 将解析结果渲染为注入给模型的文本块。 */
export function renderFileContext(result: FileContextResult): string {
  const lines: string[] = [];
  for (const f of result.files) {
    lines.push(`【用户上传的文件：${f.name}】`);
    lines.push(f.content + (f.truncated ? "\n…（内容过长已截断）" : ""));
    lines.push("【文件结束】");
  }
  for (const s of result.skipped) {
    lines.push(`（注：用户还上传了 ${s.name}，未能解析：${s.reason}）`);
  }
  return lines.join("\n");
}
