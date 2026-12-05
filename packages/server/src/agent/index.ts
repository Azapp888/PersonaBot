import type { ChatMessage, LLMChatOptions, LLMUsage, ToolDefinition } from "../types";
import type { LLMProvider } from "../llm/provider";
import { isUserAllowedForShell, runShellCommand, type ShellResult } from "./shell";

/** 暴露给模型的 shell 工具定义 */
export const SHELL_TOOL: ToolDefinition = {
  name: "run_shell",
  description:
    "在本机服务器上执行一条 shell 命令并返回其输出。可用于查询系统/文件信息、运行脚本、计算结果等。" +
    "命令有执行超时限制，输出过长会被截断；请一次只执行一条命令。",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "要执行的完整 shell 命令" },
    },
    required: ["command"],
  },
};

/** 一个可由模型调用的工具及其执行器。 */
export interface AgentTool {
  definition: ToolDefinition;
  execute: (args: any, signal?: AbortSignal) => Promise<{ output: string; ok: boolean }>;
}

export interface ShellRunRecord {
  command: string;
  output: string;
  ok: boolean;
}

export interface AgentRunResult {
  content: string;
  usage: LLMUsage;
  toolRuns: ShellRunRecord[];
}

export interface ToolRunRecord {
  name: string;
  args: Record<string, unknown>;
  output: string;
  ok: boolean;
}

export interface ToolLoopResult {
  content: string;
  usage: LLMUsage;
  toolRuns: ToolRunRecord[];
  /** 工具循环次数耗尽仍未得到文本回复 */
  exhausted?: boolean;
}

function emptyUsage(): LLMUsage {
  return { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 };
}

function addUsage(target: LLMUsage, add: LLMUsage): void {
  target.inputTokens += add.inputTokens;
  target.outputTokens += add.outputTokens;
  target.cacheHitTokens += add.cacheHitTokens;
  target.cacheMissTokens += add.cacheMissTokens;
}

/**
 * 判断消息是否以管理员配置的 shell 触发前缀开头，返回待执行的命令。
 *
 * 只认配置里的那一个前缀：历史上还硬编码了 `/shell`、`!sh`、`!shell`，
 * 导致管理员改前缀也关不掉命令入口。前缀留空 = 该入口整体关闭。
 */
export function detectShellCommand(text: string, prefix: string): string | null {
  const p = (prefix ?? "").trim();
  if (!p) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith(p)) return null;
  const rest = trimmed.slice(p.length);
  // 前缀后必须紧跟空白，避免 `/shutdown` 这类文本被误判成命令
  if (!/^[\s\u3000]/.test(rest)) return null;
  const cmd = rest.trim();
  return cmd || null;
}

/** 将 shell 执行结果渲染为面向用户的回复文本。 */
export function formatShellReply(command: string, result: ShellResult): string {
  const head = `$ ${command}`;
  if (result.timedOut) {
    return `${head}\n[命令超时，已被终止]\n${result.output}`.trim();
  }
  const body = result.output || "(无输出)";
  const tail = result.ok ? "" : `\n[退出码 ${result.exitCode}]`;
  return `${head}\n${body}${tail}`;
}

/**
 * 通用工具调用循环：模型可以多次调用任意已注册工具，直到给出最终文本回复。
 * 工具输出会回填到对话中，并在回填前截断，避免上下文与 token 失控。
 */
export async function runToolLoop(
  provider: LLMProvider,
  messages: ChatMessage[],
  tools: AgentTool[],
  options: LLMChatOptions & { maxIterations?: number } = {},
): Promise<ToolLoopResult> {
  if (!provider.chatWithTools) throw new Error("provider does not support tools");
  if (!tools.length) throw new Error("no tools registered");
  const maxIterations = options.maxIterations ?? 5;
  const byName = new Map(tools.map((t) => [t.definition.name, t]));
  const convo: ChatMessage[] = [...messages];
  const usage = emptyUsage();
  const toolRuns: ToolRunRecord[] = [];

  for (let i = 0; i < maxIterations; i++) {
    const res = await provider.chatWithTools(
      convo,
      tools.map((t) => t.definition),
      { temperature: options.temperature, maxTokens: options.maxTokens, signal: options.signal, thinking: options.thinking },
    );
    addUsage(usage, res.usage);
    if (!res.toolCalls.length) {
      return { content: res.content, usage, toolRuns };
    }
    convo.push({ role: "assistant", content: res.content ?? "", toolCalls: res.toolCalls });
    for (const call of res.toolCalls) {
      if (options.signal?.aborted) {
        return { content: "", usage, toolRuns };
      }
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.arguments || "{}");
      } catch {
        args = {};
      }
      let output: string;
      let ok = false;
      const tool = byName.get(call.name);
      if (!tool) {
        output = `错误：未知工具 ${call.name}`;
      } else {
        try {
          const r = await tool.execute(args, options.signal);
          ok = r.ok;
          output = r.output || "(无输出)";
        } catch (err) {
          output = `工具执行失败：${(err as Error).message}`;
        }
      }
      if (output.length > 6000) output = output.slice(0, 6000) + "\n…（已截断）";
      toolRuns.push({ name: call.name, args, output, ok });
      convo.push({ role: "tool", content: output, toolCallId: call.id });
    }
  }
  // 循环耗尽：不让对话静默失败，去掉工具后再要一次纯文本回复作为兜底。
  try {
    const final = await provider.chat(
      [...convo, { role: "user", content: "（工具调用次数已达上限，请基于以上工具输出直接给出最终回答，不要再调用工具。）" }],
      { temperature: options.temperature, maxTokens: options.maxTokens, signal: options.signal, thinking: options.thinking },
    );
    addUsage(usage, final.usage ?? emptyUsage());
    if (final.content?.trim()) return { content: final.content, usage, toolRuns };
  } catch (err) {
    if (options.signal?.aborted || (err as Error)?.name === "AbortError") throw err;
  }
  return {
    content: "",
    usage,
    toolRuns,
    exhausted: true,
  };
}

/**
 * 内置 shell 工具（按用户授权绑定）。
 *
 * 工具本身带一道授权检查：即便上游（pipeline）漏了过滤，未授权用户调用也只会拿到拒绝回执。
 */
export function createShellAgentTool(opts: { userId: string; allowedUsers: string | undefined }): AgentTool {
  return {
    definition: SHELL_TOOL,
    execute: async (args) => {
      if (!isUserAllowedForShell(opts.allowedUsers, opts.userId)) {
        return { output: "当前用户没有执行服务器命令的权限。", ok: false };
      }
      const command = String((args as any)?.command ?? "").trim();
      if (!command) return { output: "错误：工具调用未提供 command 参数", ok: false };
      const r = await runShellCommand(command);
      return { output: r.output || `(无输出，退出码 ${r.exitCode})`, ok: r.ok };
    },
  };
}

/**
 * 带工具调用的 Agent 循环：模型可多次请求执行 shell，直到给出最终文本回复。
 * 仅在 provider 支持工具调用时使用。
 *
 * shell 工具必须由调用方通过 `extraTools` 显式传入（且已绑定用户授权），
 * 这里不再默认注入，避免出现「没有鉴权就一直注册」的路径。
 */
export async function runAgentLoop(
  provider: LLMProvider,
  messages: ChatMessage[],
  options: LLMChatOptions & { extraTools?: AgentTool[] } = {},
): Promise<AgentRunResult> {
  const res = await runToolLoop(provider, messages, options.extraTools ?? [], options);
  return {
    content: res.content,
    usage: res.usage,
    toolRuns: res.toolRuns
      .filter((r) => r.name === SHELL_TOOL.name)
      .map((r) => ({
        command: String((r.args as any)?.command ?? ""),
        output: r.output,
        ok: r.ok,
      })),
  };
}
