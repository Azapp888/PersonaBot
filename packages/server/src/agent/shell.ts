import { exec } from "node:child_process";
import { settingsService } from "../settings/service";

export interface ShellResult {
  ok: boolean;
  output: string;
  exitCode: number | null;
  timedOut: boolean;
}

/**
 * 灾难性与「数据窃取 / 横向移动」命令黑名单。
 *
 * 注意：黑名单不是安全边界（随便换个写法就能绕过），真正的边界是「白名单用户」；
 * 这里只负责挡住最常见的破坏与窃取动作，并把命中原因回显给操作者。
 */
const BLOCKED_PATTERNS: { re: RegExp; reason: string }[] = [
  { re: /:\s*\(\s*\)\s*\{[\s\S]*\}\s*;\s*:/, reason: "疑似 fork 炸弹" },
  { re: /\bmkfs(\.\w+)?\b/i, reason: "格式化文件系统" },
  { re: /\bmke2fs\b/i, reason: "格式化文件系统" },
  { re: /\bdd\b[^\n]*\bof=\/dev\//i, reason: "直接写入块设备" },
  { re: /[>|]\s*\/dev\/[sh]d[a-z]?/i, reason: "直接写入块设备" },
  { re: /\b(shutdown|reboot|poweroff|halt)\b/i, reason: "关机/重启系统" },
  { re: /\binit\s+[06]\b/i, reason: "切换运行级别/关机" },
  { re: /\brm\b[^\n]*\s(\/\*?|~\/?|\$HOME\/?|\$\{HOME\}\/?)(?:\s|$)/i, reason: "递归删除根目录或家目录" },
  { re: /\bchmod\b[^\n]*-[a-z]*R[a-z]*[^\n]*\s\/\s*$/i, reason: "递归修改根目录权限" },
  { re: /\biptables\b[^\n]*\s-F\b/i, reason: "清空防火墙规则" },
  { re: /\b(userdel|groupdel)\b/i, reason: "删除系统用户/用户组" },
  // —— 数据窃取 / 远程执行 / 横向移动 ——
  { re: /(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(sh|bash|zsh|python3?|perl|node)\b/i, reason: "下载并直接执行远端脚本" },
  { re: /\b(powershell|pwsh)(\.exe)?\b[^\n]*(-enc|-encodedcommand|iex\b|invoke-expression)/i, reason: "PowerShell 编码或动态执行" },
  { re: /\bnc\b[^\n]*\s-e\s/i, reason: "netcat 反弹 shell" },
  { re: /\b(bash|sh)\s+-i\s+>&\s*\/dev\/tcp\//i, reason: "反弹 shell" },
  { re: /\b(cat|type|less|more|head|tail|strings|grep|findstr)\b[^\n]*(\.env\b|personabot\.db|id_rsa|\.ssh[\\/]|credentials|\.npmrc)/i, reason: "读取凭据或数据库文件" },
  { re: /\breg\s+(save|export)\b[^\n]*\b(SAM|SYSTEM|SECURITY)\b/i, reason: "导出系统凭据 hive" },
  { re: /\bcertutil\b[^\n]*-urlcache/i, reason: "certutil 下载文件" },
  { re: /\b(find|where)\b[^\n]*(\.db\b|-delete\b)/i, reason: "批量检索或删除数据库文件" },
  { re: /\b(crontab\s+-r|schtasks\s+\/delete)\b/i, reason: "清空计划任务" },
  { re: /\/etc\/(passwd|shadow|sudoers)\b/i, reason: "读取系统账号文件" },
];

/** 返回拦截原因；命令安全则返回 null。 */
export function blockedCommandReason(command: string): string | null {
  const normalized = command.replace(/\s+/g, " ").trim();
  for (const { re, reason } of BLOCKED_PATTERNS) {
    if (re.test(normalized) || re.test(command)) return reason;
  }
  return null;
}

/** 解析服务器 Agent 命令的用户白名单（逗号/换行/分号分隔）；空表示未配置（= 不开放）。 */
export function parseAllowedUsers(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\n,，;；\s]+/)
    .map((u) => u.trim())
    .filter((u) => u.length > 0);
}

/**
 * 判断指定用户是否被允许执行服务器 Agent 命令。
 *
 * 白名单为空时**默认拒绝**：历史上这里是 `return true`（空名单 = 允许所有人），
 * 结果是任何 QQ 用户只要 Bot 勾了「服务器 Agent」就能拿到宿主机 shell。
 * 现在只有显式写入白名单的用户才放行。
 */
export function isUserAllowedForShell(raw: string | undefined, userId: string): boolean {
  const allowed = parseAllowedUsers(raw);
  if (!allowed.length) return false;
  if (!userId) return false;
  return allowed.includes(userId);
}

/**
 * 是否应把 shell 工具暴露给模型。
 * 与「前缀命令」走同一道授权闸门，避免工具路径绕开白名单。
 */
export function shouldExposeShellTool(
  agentEnabled: boolean | undefined,
  raw: string | undefined,
  userId: string,
): boolean {
  return !!agentEnabled && isUserAllowedForShell(raw, userId);
}

/**
 * 在本机执行一条 shell 命令。
 * 具备超时、输出截断与灾难性命令拦截保护，命令由 Bot 所属的服务器 Agent 开关控制。
 */
export function runShellCommand(command: string): Promise<ShellResult> {
  const blocked = blockedCommandReason(command);
  if (blocked) {
    return Promise.resolve({
      ok: false,
      output: `该命令被安全策略拦截：${blocked}。如需执行请通过服务器终端手动操作。`,
      exitCode: null,
      timedOut: false,
    });
  }

  const settings = settingsService.get();
  const timeout = Math.max(1000, settings.agentShellTimeoutMs || 15000);
  const maxChars = Math.max(200, settings.agentShellMaxOutputChars || 3500);
  const cwd = process.env.AGENT_WORKDIR || process.cwd();

  return new Promise((resolve) => {
    exec(
      command,
      { timeout, maxBuffer: 2 * 1024 * 1024, cwd, windowsHide: true },
      (err, stdout, stderr) => {
        const timedOut = !!(err && (err as any).killed && (err as any).signal === "SIGTERM");
        let output = `${stdout ?? ""}${stderr ?? ""}`.trim();
        if (!output && err && !timedOut) output = (err as Error).message;
        let truncated = false;
        if (output.length > maxChars) {
          output = output.slice(0, maxChars);
          truncated = true;
        }
        const code =
          err && typeof (err as any).code === "number" ? ((err as any).code as number) : err ? 1 : 0;
        resolve({
          ok: !err,
          output: output + (truncated ? "\n…（输出已截断）" : ""),
          exitCode: code,
          timedOut,
        });
      },
    );
  });
}
