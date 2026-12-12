import { useCallback, useEffect, useRef, useState } from "react";
import { Eraser, RefreshCw, Trash2 } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import type { ConversationDetail, Persona } from "@/lib/types";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Label,
  Select,
} from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { formatDateTime } from "@/lib/utils";

/** 服务端 B-04 起给每条消息下发 fingerprint（删除时必须原样回传）。
 *  lib/types.ts 由另一会话维护，这里就地补类型，避免动共用文件。 */
type MessageWithFingerprint = { fingerprint?: string };

const roleLabels: Record<string, string> = {
  user: "用户",
  assistant: "角色",
  system: "系统",
};

type CleanupResult = { removed: number; invalidated: number; memoriesRemoved: number };

/** 会话键：始终以「用户正在看的那一份」为准，避免切换下拉后用错身份删数据。 */
type ConversationKey = { personaId: string; userId: string };

/** 删除确认里带内容摘要，避免只靠「第 N 条」误删。 */
function summarize(content: string | undefined, max = 30): string {
  const text = (content ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "（空消息）";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function ConversationsPage() {
  const { push } = useToast();
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [personaId, setPersonaId] = useState("");
  const [users, setUsers] = useState<string[]>([]);
  const [userId, setUserId] = useState("");
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [purgeMemories, setPurgeMemories] = useState(false);
  const [loading, setLoading] = useState(false);
  /**
   * 删除类操作的 in-flight 守卫（P1-23）。
   *
   * 为什么用 ref 而不是只用 state：React 的 setState 是异步的，同一 tick 内的两次点击
   * 都会读到旧的 busy=false，两请求照样会发出去。ref 的读写是同步的，
   * 第二次点击在 handler 入口就被丢弃，不会走到 confirm，更不会发出用「前移后索引」的请求。
   * busy state 只负责让按钮置灰（纯 UX），真正的正确性由 busyRef 保证。
   */
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);

  // V-12：请求序号。快速切换角色/用户时，只有最新一次请求的响应才允许落到 state。
  // api 层现已支持传入 signal（t15 第二轮），本页仍保留序号丢弃 + 卸载标记：
  // 序号同时覆盖「慢响应反弹」与「已落库的写入」，比给每个请求挂 abort 改动面更小。
  const detailSeq = useRef(0);
  const usersSeq = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // 卸载后在途响应一律作废
      detailSeq.current += 1;
      usersSeq.current += 1;
    };
  }, []);

  useEffect(() => {
    api
      .personas()
      .then((list) => {
        if (!mounted.current) return;
        setPersonas(list);
        if (list[0]) setPersonaId(list[0].id);
      })
      .catch((err) => {
        if (mounted.current) push((err as Error).message, "error");
      });
  }, [push]);

  useEffect(() => {
    if (!personaId) {
      usersSeq.current += 1;
      setUsers([]);
      setUserId("");
      setDetail(null);
      return;
    }
    const seq = ++usersSeq.current;
    // 角色切换后先清空旧会话，避免旧 detail 叠加到新角色上
    setDetail(null);
    setUsers([]);
    setUserId("");
    api
      .memoryUsers(personaId)
      .then((list) => {
        if (seq !== usersSeq.current || !mounted.current) return;
        setUsers(list);
        setUserId(list[0] ?? "");
      })
      .catch((err) => {
        if (seq !== usersSeq.current || !mounted.current) return;
        push((err as Error).message, "error");
      });
  }, [personaId, push]);

  const reload = useCallback(async () => {
    const seq = ++detailSeq.current;
    if (!personaId || !userId) {
      setDetail(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const next = await api.conversationDetail(personaId, userId);
      if (seq !== detailSeq.current || !mounted.current) return; // 过期响应，丢弃
      if (next.personaId !== personaId || next.userId !== userId) return; // 返回的不是所请求的那一份，丢弃
      setDetail(next);
    } catch (err) {
      if (seq !== detailSeq.current || !mounted.current) return;
      setDetail(null);
      push((err as Error).message, "error");
    } finally {
      if (seq === detailSeq.current && mounted.current) setLoading(false);
    }
  }, [personaId, userId, push]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const stale = !!detail && (detail.personaId !== personaId || detail.userId !== userId);

  /** 取「正在看的那一份」的键；与当前下拉不一致则提示并中止。 */
  const viewing = useCallback((): ConversationKey | null => {
    if (!detail) {
      push("当前没有可操作的会话，请先刷新", "error");
      return null;
    }
    if (detail.personaId !== personaId || detail.userId !== userId) {
      push("当前显示的会话与所选角色/用户不一致，操作已中止，请刷新后再试", "error");
      return null;
    }
    return { personaId: detail.personaId, userId: detail.userId };
  }, [detail, personaId, userId, push]);

  const afterCleanup = useCallback(
    (label: string, result: CleanupResult) => {
      const parts = [`删除 ${result.removed} 条消息`, `标记 ${result.invalidated} 条流水无效`];
      if (result.memoriesRemoved) parts.push(`清理 ${result.memoriesRemoved} 条记忆`);
      push(`${label}：${parts.join("，")}`, "success");
      void reload();
    },
    [push, reload],
  );

  /**
   * 三个删除类动作（删除一条 / 清空后续 / 重置上下文）共用：串行化 + 统一收尾。
   *
   * 修的是「双击删错」：旧实现里 index 在 confirm 时被快照，但请求发出后索引会因为前一次
   * 删除而前移，第二次点击用同一个 index 就会删掉「本来不该删的那一条」，且两次 confirm
   * 弹的还是同一段旧摘要。这里在入口同步丢弃在途期间的后续调用，因此连点两次只删一条。
   */
  const runCleanup = useCallback(
    async (label: string, action: () => Promise<CleanupResult>) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      try {
        afterCleanup(label, await action());
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          // 目标在别处被改过（另一标签页/并发）：刷新详情拿新指纹，并明确提示重新确认，不静默失败。
          push("内容已变化，请重新确认", "error");
          void reload();
        } else {
          push((err as Error).message, "error");
        }
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [afterCleanup, push, reload],
  );

  const purgeLine = purgeMemories ? "已勾选：将同时删除受影响日期的已有记忆（日记忆与原子事实）。" : null;

  const deleteMessage = async (index: number) => {
    // 在途期间直接丢弃：第二次点击既不该再弹 confirm，也不该发出用前移后索引的请求。
    if (busyRef.current) return;
    const target = viewing();
    if (!target) return;
    const message = detail?.messages.find((m) => m.index === index);
    // B-04：删除必须回传目标消息的指纹；拿不到就先刷新详情，避免直接吃 400。
    const fingerprint = (message as MessageWithFingerprint | undefined)?.fingerprint;
    if (!fingerprint) {
      push("详情已更新，请重新确认", "error");
      void reload();
      return;
    }
    const lines = [
      `确认删除用户「${target.userId}」的第 ${index + 1} 条消息？`,
      `消息摘要：${summarize(message?.content)}`,
    ];
    if (purgeLine) lines.push(purgeLine);
    lines.push("删除后无法恢复。");
    if (!confirm(lines.join("\n"))) return;
    await runCleanup("已删除", () =>
      api.deleteConversationMessage(target.personaId, target.userId, index, fingerprint, purgeMemories),
    );
  };

  const deleteFrom = async (index: number) => {
    if (busyRef.current) return;
    const target = viewing();
    if (!target) return;
    const message = detail?.messages.find((m) => m.index === index);
    const fingerprint = (message as MessageWithFingerprint | undefined)?.fingerprint;
    if (!fingerprint) {
      push("详情已更新，请重新确认", "error");
      void reload();
      return;
    }
    const rest = Math.max(1, (detail?.messages.length ?? index + 1) - index);
    const lines = [
      `确认删除用户「${target.userId}」的第 ${index + 1} 条及其后的全部消息（共 ${rest} 条）？`,
      `起删消息摘要：${summarize(message?.content)}`,
    ];
    if (purgeLine) lines.push(purgeLine);
    lines.push("删除后无法恢复。");
    if (!confirm(lines.join("\n"))) return;
    await runCleanup("已清空后续", () =>
      api.deleteConversationFrom(target.personaId, target.userId, index, fingerprint, purgeMemories),
    );
  };

  const reset = async () => {
    if (busyRef.current) return;
    const target = viewing();
    if (!target) return;
    const lines = [
      `确认重置用户「${target.userId}」的该会话？`,
      `当前共 ${detail?.messages.length ?? 0} 条消息，已摘要至第 ${detail?.summarizedUpto ?? 0} 条。`,
      "将清空全部聊天原文、滚动摘要与状态，并把历史流水标记为无效。",
    ];
    if (purgeLine) lines.push(purgeLine);
    if (!confirm(lines.join("\n"))) return;
    await runCleanup("已重置", () => api.resetConversation(target.personaId, target.userId, purgeMemories));
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>会话管理</CardTitle>
          <Button variant="outline" size="sm" onClick={() => void reload()} disabled={loading}>
            <RefreshCw className={loading ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
            刷新
          </Button>
        </CardHeader>
        <CardContent className="grid gap-4 pt-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>角色</Label>
            <Select value={personaId} onChange={(e) => setPersonaId(e.target.value)}>
              <option value="">选择角色</option>
              {personas.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>用户</Label>
            <Select value={userId} onChange={(e) => setUserId(e.target.value)}>
              <option value="">选择用户</option>
              {users.map((u) => (
                <option key={u} value={u}>
                  {u}
                </option>
              ))}
            </Select>
          </div>
          <label className="flex items-center gap-2 text-sm text-muted-foreground sm:col-span-2">
            <input
              type="checkbox"
              checked={purgeMemories}
              onChange={(e) => setPurgeMemories(e.target.checked)}
              className="h-4 w-4 accent-stamp"
            />
            同时删除受影响日期的已有记忆（日记忆与原子事实）
          </label>
        </CardContent>
      </Card>

      {stale && (
        <div className="border-l-[3px] border-alert bg-alert/10 px-4 py-3 text-[13px] leading-relaxed text-ink">
          正在加载所选角色/用户的会话，当前显示的内容与下拉选择不一致，期间禁止删除类操作。
        </div>
      )}

      {detail && (
        <Card>
          <CardHeader>
            <CardTitle>
              {detail.personaName} · {detail.userId}
            </CardTitle>
            <div className="flex items-center gap-2">
              {stale && <Badge variant="warning">未同步</Badge>}
              <Badge variant="secondary">{detail.messages.length} 条</Badge>
              <Button variant="destructive" size="sm" onClick={reset} disabled={stale || busy}>
                <Eraser className="h-4 w-4" />
                重置上下文
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-4 pt-4">
            <div className="border border-rule bg-ink/[0.02] p-3 text-sm">
              <div className="mb-1 flex flex-wrap items-center gap-2 font-mono text-[11px] uppercase tracking-[0.08em] text-muted-foreground">
                <span>
                  滚动摘要 · 已摘要至第 {detail.summarizedUpto} 条
                  {detail.updatedAt ? ` · 更新于 ${formatDateTime(detail.updatedAt)}` : ""}
                </span>
              </div>
              <p className="whitespace-pre-wrap break-words text-muted-foreground">
                {detail.summary.trim() || "（暂无摘要）"}
              </p>
            </div>

            {!detail.messages.length && <p className="text-sm text-muted-foreground">该会话暂无消息。</p>}

            <div className="space-y-2">
              {detail.messages.map((message) => (
                <div key={message.index} className="border border-rule bg-panel">
                  <div className="flex flex-wrap items-center gap-2 border-b border-rule px-3 py-2">
                    <Badge variant={message.role === "user" ? "secondary" : "default"}>
                      {roleLabels[message.role] ?? message.role}
                    </Badge>
                    <span className="font-mono text-[11px] text-muted-foreground">#{message.index + 1}</span>
                    {message.timestamp && (
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {formatDateTime(message.timestamp)}
                      </span>
                    )}
                    <div className="ml-auto flex items-center gap-1">
                      <Button variant="ghost" size="sm" onClick={() => deleteMessage(message.index)} disabled={stale || busy}>
                        <Trash2 className="h-3.5 w-3.5" />
                        删除
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => deleteFrom(message.index)} disabled={stale || busy}>
                        <Eraser className="h-3.5 w-3.5" />
                        清空后续
                      </Button>
                    </div>
                  </div>
                  <p className="whitespace-pre-wrap break-words px-3 py-2 text-sm">{message.content || "（空）"}</p>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
