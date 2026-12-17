import { useEffect, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { Download, Play, RefreshCw, Save, Server, Sparkles } from "lucide-react";
import { api } from "@/lib/api";
import { useSetup } from "@/lib/setup";
import type { AppSettings, ModelRecord, ProactivePlansResponse, UpdateInfo, UpdateProgressEvent, UpdateResult } from "@/lib/types";
import { UpdateOverlay, type UpdateProgressStep } from "@/components/UpdateOverlay";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Select,
  Switch,
} from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div>
      <Label>{label}</Label>
      {children}
      {hint && <p className="mt-1.5 text-[12px] leading-relaxed text-muted">{hint}</p>}
    </div>
  );
}

function ToggleRow({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 border border-rule p-3.5 transition-colors">
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-ink">{label}</div>
        {hint && <div className="mt-0.5 text-[12px] leading-relaxed text-muted">{hint}</div>}
      </div>
      <Switch checked={checked} onCheckedChange={onChange} />
    </div>
  );
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

const TIMEZONE_OPTIONS: { value: string; label: string }[] = [
  { value: "Asia/Shanghai", label: "北京时间（Asia/Shanghai · UTC+8）" },
  { value: "server", label: "服务器时间（跟随系统时区）" },
  { value: "Asia/Hong_Kong", label: "Asia/Hong_Kong（香港 · UTC+8）" },
  { value: "Asia/Taipei", label: "Asia/Taipei（台北 · UTC+8）" },
  { value: "Asia/Tokyo", label: "Asia/Tokyo（日本 · UTC+9）" },
  { value: "Asia/Seoul", label: "Asia/Seoul（韩国 · UTC+9）" },
  { value: "Asia/Singapore", label: "Asia/Singapore（新加坡 · UTC+8）" },
  { value: "Europe/London", label: "Europe/London（伦敦）" },
  { value: "Europe/Paris", label: "Europe/Paris（巴黎）" },
  { value: "America/New_York", label: "America/New_York（纽约）" },
  { value: "America/Los_Angeles", label: "America/Los_Angeles（洛杉矶）" },
  { value: "UTC", label: "UTC（协调世界时）" },
];

function effectiveTz(tz: string): string | undefined {
  return !tz || tz === "server" ? undefined : tz;
}

function tzLabel(tz: string): string {
  if (!tz || tz === "server") {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return `服务器时间（${resolved}）`;
  }
  return TIMEZONE_OPTIONS.find((o) => o.value === tz)?.label ?? tz;
}

function formatClock(ts: number, tz?: string): string {
  const d = new Date(ts);
  const zone = effectiveTz(tz ?? "");
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      hourCycle: "h23",
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    const wd = new Intl.DateTimeFormat("zh-CN", { timeZone: zone, weekday: "short" }).format(d);
    return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")} ${wd}`;
  } catch {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(
      d.getSeconds(),
    )} ${WEEKDAYS[d.getDay()]}`;
  }
}

function offsetLabel(ts: number, tz?: string): string {
  try {
    const name =
      new Intl.DateTimeFormat("en-US", { timeZone: effectiveTz(tz ?? ""), timeZoneName: "longOffset" })
        .formatToParts(new Date(ts))
        .find((p) => p.type === "timeZoneName")?.value ?? "";
    return name.replace("GMT", "UTC");
  } catch {
    return "";
  }
}

export function SettingsPage() {
  const { push } = useToast();
  const navigate = useNavigate();
  const { restart: restartSetup, status: setupStatus } = useSetup();
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [models, setModels] = useState<ModelRecord[]>([]);
  const [info, setInfo] = useState<any>(null);
  const [saving, setSaving] = useState(false);
  const [paintingApiKey, setPaintingApiKey] = useState("");
  const [githubToken, setGithubToken] = useState("");
  const [snapshot, setSnapshot] = useState("");
  const [serverOffset, setServerOffset] = useState<number | null>(null);
  const [tick, setTick] = useState(Date.now());
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [applyingUpdate, setApplyingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateResult | null>(null);
  const [plans, setPlans] = useState<ProactivePlansResponse | null>(null);
  // 一键更新的全屏进度：streaming=进行中，restarting=等待服务重启，backOnline=已恢复
  const [updateRun, setUpdateRun] = useState<{
    open: boolean;
    steps: UpdateProgressStep[];
    percent: number;
    restarting: boolean;
    backOnline: boolean;
    finished: false | { ok: boolean; message: string };
  }>({ open: false, steps: [], percent: 0, restarting: false, backOnline: false, finished: false });

  const refreshServerTime = async () => {
    const t = await api.systemTime();
    setServerOffset(t.now - Date.now());
  };

  const load = async () => {
    const [s, modelList] = await Promise.all([api.settings(), api.models()]);
    setSettings(s);
    setModels(modelList);
    setSnapshot(JSON.stringify(s));
    setInfo(await api.systemInfo());
    await refreshServerTime();
  };

  useEffect(() => {
    load().catch(() => undefined);
  }, []);

  useEffect(() => {
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const set = (patch: Partial<AppSettings>) => setSettings((s) => (s ? { ...s, ...patch } : s));

  /** 重新走一遍初始化引导：只重置引导状态，不动已配好的模型与角色。 */
  const rerunSetup = async () => {
    try {
      await restartSetup();
      navigate("/setup");
    } catch (err) {
      push((err as Error).message);
    }
  };

  const save = async () => {
    if (!settings) return;
    setSaving(true);
    try {
      const payload: any = { ...settings };
      if (paintingApiKey) payload.paintingApiKey = paintingApiKey;
      if (githubToken) payload.githubToken = githubToken;
      delete payload.paintingApiKeySet;
      delete payload.githubTokenSet;
      await api.updateSettings(payload);
      setPaintingApiKey("");
      setGithubToken("");
      push("设置已保存", "success");
      await load();
    } catch (err) {
      push((err as Error).message, "error");
    } finally {
      setSaving(false);
    }
  };

  const checkForUpdate = async () => {
    setCheckingUpdate(true);
    setUpdateResult(null);
    try {
      const info = await api.checkUpdate();
      setUpdateInfo(info);
      push(info.message, info.available ? "info" : info.ok ? "success" : "error");
    } catch (err) {
      push((err as Error).message, "error");
    } finally {
      setCheckingUpdate(false);
    }
  };

  const applyUpdateNow = async () => {
    if (!window.confirm("将从选定镜像（国内 AtomGit / 境外 GitHub）拉取最新代码并重新安装依赖、构建，完成后服务自动重启。期间不可使用，确认继续？")) return;
    setApplyingUpdate(true);
    setUpdateResult(null);
    setUpdateRun({ open: true, steps: [], percent: 0, restarting: false, backOnline: false, finished: false });

    const pushStep = (event: UpdateProgressEvent) => {
      if (event.type === "step" || event.type === "restart") {
        setUpdateRun((prev) => ({
          ...prev,
          percent: event.percent ?? prev.percent,
          steps: [
            ...prev.steps,
            {
              step: event.step ?? "unknown",
              name: event.name ?? event.step ?? "步骤",
              status: event.status ?? "start",
              message: event.message,
              percent: event.percent,
            },
          ],
          restarting: prev.restarting || event.step === "restart",
        }));
      } else if (event.type === "done") {
        const result = event.result;
        setUpdateRun((prev) => ({
          ...prev,
          percent: 100,
          finished: result ? { ok: result.ok, message: result.message } : { ok: true, message: "更新完成" },
          restarting: prev.restarting || !!result?.restartRequired,
        }));
        if (result) {
          setUpdateResult({
            ok: result.ok,
            mode: "git",
            steps: [],
            message: result.message,
            previousCommit: result.previousCommit ?? null,
            newCommit: result.newCommit ?? null,
            restartRequired: result.restartRequired,
            guidance: result.guidance,
          });
        }
      }
    };

    try {
      await api.updateStream(pushStep);
    } catch {
      // 服务重启会主动断开连接：只要之前已进入重启阶段就不算失败
      setUpdateRun((prev) => ({
        ...prev,
        restarting: true,
      }));
    }

    // 轮询等待服务恢复：成功后引导刷新，失败则停在错误状态
    const startedAt = Date.now();
    const TIMEOUT_MS = 5 * 60 * 1000;
    const poll = async (): Promise<void> => {
      try {
        await api.systemTime();
        setUpdateRun((prev) => ({ ...prev, backOnline: true, restarting: true, percent: 100 }));
        setApplyingUpdate(false);
        return;
      } catch {
        if (Date.now() - startedAt > TIMEOUT_MS) {
          setUpdateRun((prev) => ({
            ...prev,
            finished: prev.finished === false ? { ok: false, message: "等待服务恢复超时，请手动检查服务是否已启动。" } : prev.finished,
          }));
          setApplyingUpdate(false);
          return;
        }
        setTimeout(() => void poll(), 2000);
      }
    };
    setTimeout(() => void poll(), 2500);
  };

  const runProactive = async () => {
    try {
      const res = await api.runProactive();
      if (res.sent > 0) {
        push(`已发送 ${res.sent} 条主动消息${res.errors.length ? `，${res.errors.length} 条失败` : ""}`, "success");
      } else if (res.errors.length) {
        push(`发送失败：${res.errors[0]}`, "error");
      } else if (res.skipped.length) {
        push(`未发送：${res.skipped[0].reason}`, "info");
      } else {
        push("没有可发送的目标（请确认角色与 Bot 已启用、且用户有过对话）", "info");
      }
    } catch (err) {
      push((err as Error).message, "error");
    }
  };

  if (!settings) return <div className="font-mono text-[12px] text-muted">加载中</div>;

  const dirty = snapshot !== "" && JSON.stringify(settings) !== snapshot;

  return (
    <div className="space-y-4 pb-28 lg:space-y-6 lg:pb-0">
      <Card>
        <CardHeader>
          <CardTitle>基础服务</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Field label="管理后台端口">
            <Input type="number" value={settings.adminPort} onChange={(e) => set({ adminPort: Number(e.target.value) })} />
          </Field>
          <Field label="消息防抖窗口（毫秒）" hint="多条消息在此窗口内合并为一次回复">
            <Input
              type="number"
              value={settings.messageDebounceMs}
              onChange={(e) => set({ messageDebounceMs: Number(e.target.value) })}
            />
          </Field>
          <Field label="记忆注入的最近对话条数">
            <Input
              type="number"
              value={settings.memoryInjectConversationLimit}
              onChange={(e) => set({ memoryInjectConversationLimit: Number(e.target.value) })}
            />
          </Field>
          <Field label="Bot 服务说明">
            <Input value={settings.botServiceNote} onChange={(e) => set({ botServiceNote: e.target.value })} />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>全局模型</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="md:col-span-2">
            <Field
              label="全局模型"
              hint="记忆总结、上下文压缩、每日日程、用户画像、主动消息规划等所有后台任务统一使用这个模型。留空则自动使用第一个已启用的模型。"
            >
              <Select value={settings.globalModelId} onChange={(e) => set({ globalModelId: e.target.value })}>
                <option value="">自动（第一个已启用的模型）</option>
                {models
                  .filter((m) => m.enabled)
                  .map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}（{m.modelId}）
                    </option>
                  ))}
              </Select>
            </Field>
            {settings.globalModelId && !models.some((m) => m.id === settings.globalModelId && m.enabled) && (
              <p className="mt-1.5 text-[12px] text-alert">该模型已被删除或停用，后台任务会回退到第一个已启用的模型。</p>
            )}
          </div>
          <div className="md:col-span-2 border border-rule bg-ink/[0.02] p-3.5 text-[12px] leading-relaxed text-muted">
            记忆总结与上下文压缩都走这个模型；聊天回复仍然按 Bot 分配的模型执行（在「Bot 管理」里配置），两者互不影响。
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>消息与缓存</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <ToggleRow
            label="启用缓存优化"
            hint="前缀稳定 + 只追加会话，提升 prompt cache 命中率"
            checked={settings.cacheEnabled}
            onChange={(v) => set({ cacheEnabled: v })}
          />
          <ToggleRow
            label="多行回复分条发送"
            hint="同一 msg_id + 递增 msg_seq 逐条发送"
            checked={settings.splitMessages}
            onChange={(v) => set({ splitMessages: v })}
          />
          <Field label="时区" hint="注入模型的时间按此时区显示，可选北京时间或服务器时间">
            <Select value={settings.timezone} onChange={(e) => set({ timezone: e.target.value })}>
              {TIMEZONE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
              {!TIMEZONE_OPTIONS.some((o) => o.value === settings.timezone) && (
                <option value={settings.timezone}>{settings.timezone}</option>
              )}
            </Select>
          </Field>
          <div className="border border-rule bg-ink/[0.02] p-3.5 md:col-span-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="call-label">
                  当前系统时间 · {serverOffset !== null ? `${tzLabel(settings.timezone)} · ${offsetLabel(tick + serverOffset, settings.timezone)}` : "（未校准，按本地时钟显示）"}
                </div>
                <div className="mt-1 font-mono text-[20px] font-medium tabular-nums text-ink">
                  {formatClock(tick + (serverOffset ?? 0), settings.timezone)}
                </div>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => refreshServerTime().then(() => push("已按服务器时间校准")).catch(() => push("校准失败", "error"))}
              >
                <RefreshCw className="h-3.5 w-3.5" /> 重新校准
              </Button>
            </div>
            <div className="mt-1.5 text-[12px] leading-relaxed text-muted">
              以服务器实时时间校准，并按上方时区显示。所有模型动作（回复、主动消息、每日问候、记忆整理）都会注入当前真实时间。
            </div>
          </div>
          <Field label="单次最多分条数" hint="被动回复上限：单聊 4 次、群聊 5 次，超出合并进最后一条">
            <Input
              type="number"
              value={settings.splitMaxMessages}
              onChange={(e) => set({ splitMaxMessages: Number(e.target.value) })}
            />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>每日问候</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <ToggleRow
            label="启用每日自动问候"
            hint="每个用户每天最多发 N 次，优先在其活跃时段发送；已对话的用户同样会收到"
            checked={settings.dailyMessageEnabled}
            onChange={(v) => set({ dailyMessageEnabled: v })}
          />
          <Field label="默认发送时间（小时）" hint="用户尚无活跃时段记录时，在该小时之后发送，0-23">
            <Input
              type="number"
              min={0}
              max={23}
              value={settings.dailyMessageHour}
              onChange={(e) => set({ dailyMessageHour: Number(e.target.value) })}
            />
          </Field>
          <Field label="每天最多问候次数" hint="每个用户每天最多发送几次每日问候，默认 1">
            <Input
              type="number"
              min={1}
              value={settings.dailyMessageMaxPerDay}
              onChange={(e) => set({ dailyMessageMaxPerDay: Number(e.target.value) })}
            />
          </Field>
          <Field label="两次问候最小间隔（分钟）" hint="次数大于 1 时生效，避免刚发完又发，默认 240">
            <Input
              type="number"
              min={1}
              value={settings.dailyMessageMinGapMinutes}
              onChange={(e) => set({ dailyMessageMinGapMinutes: Number(e.target.value) })}
            />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>上下文与记忆</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <ToggleRow
            label="启用上下文摘要"
            hint="超出窗口的更早对话压缩成摘要，强制保留未完成任务 / 情绪 / 长期记忆点"
            checked={settings.contextSummaryEnabled}
            onChange={(v) => set({ contextSummaryEnabled: v })}
          />
          <ToggleRow
            label="启用状态校验（防催睡）"
            hint="作业未完成时强制任务拆解；拦截并重试“去睡吧/早点休息”类回复"
            checked={settings.guardrailEnabled}
            onChange={(v) => set({ guardrailEnabled: v })}
          />
          <Field label="滑动窗口保留轮数" hint="始终保留最近 N 轮的原始对话，保证短期语气连贯">
            <Input
              type="number"
              value={settings.contextRecentRounds}
              onChange={(e) => set({ contextRecentRounds: Number(e.target.value) })}
            />
          </Field>
          <ToggleRow
            label="实时记忆（对话中提炼事实）"
            hint="对话中命中约定/偏好/重要信息时立即写入长期记忆，下一轮即可想起，无需等到每日整理"
            checked={settings.realtimeFactEnabled}
            onChange={(v) => set({ realtimeFactEnabled: v })}
          />
          <ToggleRow
            label="每日角色日程"
            hint="每天为角色生成当日作息日程并注入提示词，让言行符合身份（如学生上课时段不闲聊）"
            checked={settings.scheduleEnabled}
            onChange={(v) => set({ scheduleEnabled: v })}
          />
          <Field label="日程生成时间（小时）" hint="每天在该小时为角色生成当日日程，默认 0（即 0 点），0-23">
            <Input
              type="number"
              min={0}
              max={23}
              value={settings.scheduleGenerateHour}
              onChange={(e) => set({ scheduleGenerateHour: Number(e.target.value) })}
            />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>主动消息智能规划</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="md:col-span-2">
            <ToggleRow
              label="让模型决定下次主动找你的时间"
              hint="每天聊完天后，由全局模型根据近期聊天热度给出：下次主动发消息的时间、这一轮最多发几条、每条回几行几段。用户一回复就作废重排。"
              checked={settings.proactiveSmartPlanEnabled}
              onChange={(v) => set({ proactiveSmartPlanEnabled: v })}
            />
          </div>
          <Field label="参考聊天窗口（小时）" hint="模型据此判断热度，默认 72 小时">
            <Input
              type="number"
              min={1}
              value={settings.proactivePlanWindowHours}
              onChange={(e) => set({ proactivePlanWindowHours: Number(e.target.value) })}
            />
          </Field>
          <Field label="最短间隔（分钟）" hint="模型给出的时间不会比这更近，默认 30">
            <Input
              type="number"
              min={1}
              value={settings.proactivePlanMinGapMinutes}
              onChange={(e) => set({ proactivePlanMinGapMinutes: Number(e.target.value) })}
            />
          </Field>
          <Field label="最长间隔（小时）" hint="模型给出的时间不会比这更远，默认 48">
            <Input
              type="number"
              min={1}
              value={settings.proactivePlanMaxGapHours}
              onChange={(e) => set({ proactivePlanMaxGapHours: Number(e.target.value) })}
            />
          </Field>
          <Field label="单轮最多条数" hint="模型一次最多能安排几条主动消息，1-10，默认 6">
            <Input
              type="number"
              min={1}
              max={10}
              value={settings.proactivePlanMaxQuota}
              onChange={(e) => set({ proactivePlanMaxQuota: Number(e.target.value) })}
            />
          </Field>
          <div className="md:col-span-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
            <Button
              variant="outline"
              className="w-full"
              onClick={() =>
                api
                  .replanProactive({ force: true })
                  .then((r) => push(`已重新规划：${r.planned ?? 0} 个用户`, "success"))
                  .catch((err) => push((err as Error).message, "error"))
              }
            >
              <Sparkles className="h-3.5 w-3.5" /> 立即重新规划
            </Button>
            <Button
              variant="outline"
              className="w-full"
              onClick={() =>
                api
                  .resetProactivePlans()
                  .then((r) => push(`已清空 ${r.removed} 条待发主动消息`))
                  .catch((err) => push((err as Error).message, "error"))
              }
            >
              <RefreshCw className="h-3.5 w-3.5" /> 清空待发规划
            </Button>
            <Button
              variant="outline"
              className="w-full"
              onClick={() =>
                api
                  .proactivePlans()
                  .then((r) => {
                    setPlans(r);
                    push(`待发 ${r.pending.length} 条，已规划用户 ${r.profiles.length} 个`);
                  })
                  .catch((err) => push((err as Error).message, "error"))
              }
            >
              <Play className="h-3.5 w-3.5" /> 查看当前规划
            </Button>
          </div>
          {plans && (
            <div className="md:col-span-2 space-y-2">
              {plans.pending.length === 0 ? (
                <p className="text-[12px] text-muted">目前没有待发的主动消息。</p>
              ) : (
                <div className="border border-rule">
                  <div className="border-b border-rule bg-ink/[0.02] px-3 py-2 font-mono text-[11px] uppercase tracking-[0.08em] text-muted">
                    待发 {plans.pending.length} 条
                  </div>
                  <div className="divide-y divide-rule">
                    {plans.pending.map((p) => (
                      <div key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-[12px]">
                        <span className="font-mono text-ink">{formatClock(p.dueAt, settings.timezone)}</span>
                        <span className="text-ink">
                          {p.personaName ?? p.personaId} → {p.nickname || p.userId}
                        </span>
                        <Badge variant="secondary">
                          第 {p.quotaIndex}/{p.quotaTotal} 条
                        </Badge>
                        <Badge variant="secondary">
                          ≤{p.maxParagraphs} 段 / ≤{p.maxLines} 行
                        </Badge>
                        <Badge variant={p.heat >= 7 ? "success" : p.heat <= 3 ? "destructive" : "warning"}>
                          热度 {p.heat}
                        </Badge>
                        {p.reason && <span className="min-w-0 flex-1 truncate text-muted" title={p.reason}>{p.reason}</span>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>文件与服务器 Agent</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <ToggleRow
            label="处理用户发来的文件"
            hint="用户上传文本类文件（txt/md/json/csv/日志/代码等）时自动解析为本轮对话上下文"
            checked={settings.fileHandlingEnabled}
            onChange={(v) => set({ fileHandlingEnabled: v })}
          />
          <Field label="单文件大小上限（字节）" hint="超过则跳过，默认 2000000">
            <Input
              type="number"
              value={settings.fileMaxBytes}
              onChange={(e) => set({ fileMaxBytes: Number(e.target.value) })}
            />
          </Field>
          <Field label="Shell 触发前缀" hint="用户消息以此前缀开头时直接执行 shell 命令；留空则关闭该入口">
            <Input
              value={settings.agentShellPrefix}
              onChange={(e) => set({ agentShellPrefix: e.target.value })}
            />
          </Field>
          <Field label="Shell 超时（毫秒）" hint="超时后命令会被强制终止，默认 15000">
            <Input
              type="number"
              value={settings.agentShellTimeoutMs}
              onChange={(e) => set({ agentShellTimeoutMs: Number(e.target.value) })}
            />
          </Field>
          <Field label="Shell 输出字符上限" hint="超出部分会被截断，默认 3500">
            <Input
              type="number"
              value={settings.agentShellMaxOutputChars}
              onChange={(e) => set({ agentShellMaxOutputChars: Number(e.target.value) })}
            />
          </Field>
          <div className="md:col-span-2">
            <Label>命令白名单用户（必填）</Label>
            <textarea
              className="mt-1 min-h-[72px] w-full border border-rule bg-field px-3 py-2 text-[13px] text-ink outline-none placeholder:text-muted focus-visible:border-stamp focus-visible:ring-1 focus-visible:ring-stamp/40"
              placeholder="允许执行服务器命令的 QQ 号，每行一个，例如：&#10;123456789"
              value={settings.agentShellAllowedUsers}
              onChange={(e) => set({ agentShellAllowedUsers: e.target.value })}
            />
            <p className="mt-1 text-[12px] leading-relaxed text-muted">
              留空表示<strong className="font-medium text-ink">不开放</strong>：任何用户都无法触发命令前缀或让模型调用 shell 工具。
              只有列在这里的 QQ 号才会被授权，命令执行结果会直接回发到聊天窗口。
            </p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>敏感词过滤</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <ToggleRow
            label="启用敏感词过滤"
            hint="命中用户消息时按下方策略处理，默认关闭"
            checked={settings.keywordFilterEnabled}
            onChange={(v) => set({ keywordFilterEnabled: v })}
          />
          <Field label="命中策略" hint="拦截：不进入模型并回复固定提示；替换：命中词替换为 * 后继续">
            <Select
              value={settings.keywordFilterAction}
              onChange={(e) => set({ keywordFilterAction: e.target.value })}
            >
              <option value="block">拦截</option>
              <option value="replace">替换为 *</option>
            </Select>
          </Field>
          <div className="md:col-span-2">
            <Label>敏感词表</Label>
            <textarea
              className="mt-1 min-h-[96px] w-full border border-rule bg-field px-3 py-2 text-[13px] text-ink outline-none placeholder:text-muted focus-visible:border-stamp focus-visible:ring-1 focus-visible:ring-stamp/40"
              placeholder="每行一个词，或用逗号 / 分号分隔"
              value={settings.keywordFilterWords}
              onChange={(e) => set({ keywordFilterWords: e.target.value })}
            />
            <p className="mt-1 text-[12px] text-muted">仅作基础过滤，非内容审查；留空则不生效。</p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>记忆文件 AI 追加</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-3">
          <ToggleRow
            label="允许 AI 在用户编辑过的记忆文件上追加内容"
            hint="开启后，每日记忆生成时会把新累积内容追加到文件末尾的 AI 追加区，用户原文不会被修改。还需在记忆页为具体文件打开追加开关。"
            checked={settings.memoryFileAppendEnabled}
            onChange={(v) => set({ memoryFileAppendEnabled: v })}
          />
          <ToggleRow
            label="记忆文件增量注入"
            hint="开启后，同一会话内记忆文件内容未变化时只注入占位提示，避免每轮重复占用 Token；会话超时后自动全量注入。"
            checked={settings.memoryFileIncremental}
            onChange={(v) => set({ memoryFileIncremental: v })}
          />
          <Field label="单文件注入字节上限" hint="单个记忆文件注入 system prompt 的最大字节数，超出部分保尾弃头（保留最近内容），默认 4096。">
            <Input
              type="number"
              min={512}
              value={settings.memoryFileMaxBytes}
              onChange={(e) => set({ memoryFileMaxBytes: Number(e.target.value) })}
            />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>视觉与图片</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="md:col-span-2">
            <Field
              label="视觉副模型"
              hint="主模型不支持读图时，先用该模型把图片转述为文本，再交给主模型。留空则自动选择首个已启用且支持读图的模型。"
            >
              <Select
                value={settings.visionFallbackModelId}
                onChange={(e) => set({ visionFallbackModelId: e.target.value })}
              >
                <option value="">自动选择</option>
                {models
                  .filter((m) => m.enabled && m.supportsVision)
                  .map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}（{m.modelId}）
                    </option>
                  ))}
              </Select>
            </Field>
            <p className="mt-1.5 text-[12px] leading-relaxed text-muted">
              图片会先校验真实格式（PNG / JPEG / GIF / WebP）与厂商大小上限；QQ 平台单图最多 8MB。
            </p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>成本预算</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <Field
            label="每日 Token 预算"
            hint="按本地自然日累计输入 + 输出 token。填 0 表示不限制；超限后按下方策略处理，避免异常流量打爆账单。"
          >
            <Input
              type="number"
              min={0}
              value={settings.tokenDailyBudget}
              onChange={(e) => set({ tokenDailyBudget: Number(e.target.value) })}
            />
          </Field>
          <Field label="超限策略" hint="本地拒答：不调用模型，直接用兜底文案回复；降级：切换到指定模型继续对话。">
            <Select value={settings.tokenBudgetAction} onChange={(e) => set({ tokenBudgetAction: e.target.value })}>
              <option value="block">本地拒答</option>
              <option value="degrade">切换到降级模型</option>
            </Select>
          </Field>
          <div className="md:col-span-2">
            <Field
              label="降级模型"
              hint="仅在策略为「切换到降级模型」时生效。留空或该模型被停用时，降级不可用，将回退为本地拒答。"
            >
              <Select
                value={settings.tokenBudgetFallbackModelId}
                onChange={(e) => set({ tokenBudgetFallbackModelId: e.target.value })}
              >
                <option value="">不启用降级</option>
                {models
                  .filter((m) => m.enabled)
                  .map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}（{m.modelId}）
                    </option>
                  ))}
              </Select>
            </Field>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>AI 绘画</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="md:col-span-2">
            <ToggleRow label="全局启用绘画" checked={settings.paintingEnabled} onChange={(v) => set({ paintingEnabled: v })} />
          </div>
          <Field label="全局每日绘画上限">
            <Input
              type="number"
              value={settings.paintingGlobalDailyLimit}
              onChange={(e) => set({ paintingGlobalDailyLimit: Number(e.target.value) })}
            />
          </Field>
          <Field label="每个角色每日上限">
            <Input
              type="number"
              value={settings.paintingPersonaDailyLimit}
              onChange={(e) => set({ paintingPersonaDailyLimit: Number(e.target.value) })}
            />
          </Field>
          <Field label="图片模型">
            <Input value={settings.paintingModel} onChange={(e) => set({ paintingModel: e.target.value })} />
          </Field>
          <Field label="图片 API Base">
            <Input value={settings.paintingApiBase} onChange={(e) => set({ paintingApiBase: e.target.value })} />
          </Field>
          <Field label="图片尺寸">
            <Input value={settings.paintingSize} onChange={(e) => set({ paintingSize: e.target.value })} />
          </Field>
          <div className="md:col-span-2">
            <Field
              label={`图片 API Key${settings.paintingApiKeySet ? "（已配置，留空不修改）" : ""}`}
              hint="用于文生图接口的 API Key"
            >
              <Input
                type="password"
                value={paintingApiKey}
                onChange={(e) => setPaintingApiKey(e.target.value)}
                placeholder={settings.paintingApiKeySet ? "已配置，留空不修改" : "sk-..."}
              />
            </Field>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Skill 自动更新</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Field label="GitHub 仓库地址">
            <Input value={settings.skillRepoUrl} onChange={(e) => set({ skillRepoUrl: e.target.value })} />
          </Field>
          <Field label="分支">
            <Input value={settings.skillBranch} onChange={(e) => set({ skillBranch: e.target.value })} />
          </Field>
          <Field label="更新 Cron 表达式">
            <Input value={settings.skillUpdateCron} onChange={(e) => set({ skillUpdateCron: e.target.value })} />
          </Field>
          <Field
            label={`GitHub Token${settings.githubTokenSet ? "（已配置，留空不修改）" : ""}`}
            hint="私有仓库需要"
          >
            <Input
              type="password"
              value={githubToken}
              onChange={(e) => setGithubToken(e.target.value)}
              placeholder={settings.githubTokenSet ? "已配置，留空不修改" : "ghp_..."}
            />
          </Field>
        </CardContent>
      </Card>

      <div className="hidden justify-end lg:flex">
        <Button onClick={save} disabled={saving}>
          <Save className="h-3.5 w-3.5" /> {saving ? "保存中" : "保存设置"}
        </Button>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>系统信息与运维操作</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-2 gap-3 text-[13px] md:grid-cols-4">
            <div className="border border-rule bg-ink/[0.02] p-3">
              <div className="call-label">Node 版本</div>
              <div className="mt-1 font-mono text-[13px] text-ink">{info?.nodeVersion}</div>
            </div>
            <div className="border border-rule bg-ink/[0.02] p-3">
              <div className="call-label">内存占用</div>
              <div className="mt-1 font-mono text-[13px] text-ink">{info?.memoryRssMb} MB</div>
            </div>
            <div className="border border-rule bg-ink/[0.02] p-3">
              <div className="call-label">运行时长</div>
              <div className="mt-1 font-mono text-[13px] text-ink">{info?.uptimeSeconds}s</div>
            </div>
            <div className="border border-rule bg-ink/[0.02] p-3">
              <div className="call-label">数据目录</div>
              <div className="mt-1 truncate font-mono text-[13px] text-ink" title={info?.dataDir}>
                {info?.dataDir}
              </div>
            </div>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            <Button variant="outline" className="w-full sm:w-auto" onClick={runProactive}>
              <Play className="h-3.5 w-3.5" /> 立即执行主动消息
            </Button>
            <Button
              variant="outline"
              className="w-full sm:w-auto"
              onClick={() =>
                api
                  .refreshTokens()
                  .then(() => push("已刷新 Token"))
                  .catch((err) => push((err as Error).message, "error"))
              }
            >
              <RefreshCw className="h-3.5 w-3.5" /> 刷新所有 Token
            </Button>
            <Button
              variant="outline"
              className="w-full sm:w-auto"
              onClick={() =>
                api
                  .reloadBots()
                  .then(() => push("已重载 Bot 网关"))
                  .catch((err) => push((err as Error).message, "error"))
              }
            >
              <Server className="h-3.5 w-3.5" /> 重载 Bot 网关
            </Button>
            <Button variant="outline" className="w-full sm:w-auto" onClick={rerunSetup}>
              <Sparkles className="h-3.5 w-3.5" /> 重新运行初始化引导
            </Button>
          </div>
          <div className="call-label">
            初始化引导：
            {setupStatus?.initialized
              ? `已完成${setupStatus.completedAt ? ` · ${new Date(setupStatus.completedAt).toLocaleString()}` : ""}`
              : "未完成"}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>检查更新</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            <Button variant="outline" className="w-full sm:w-auto" onClick={checkForUpdate} disabled={checkingUpdate || applyingUpdate}>
              <RefreshCw className={cn("h-3.5 w-3.5", checkingUpdate && "animate-spin")} />
              {checkingUpdate ? "检查中" : "检查更新"}
            </Button>
            {updateInfo?.canAutoUpdate !== false && (
              <Button
                className="w-full sm:w-auto"
                onClick={applyUpdateNow}
                disabled={applyingUpdate || checkingUpdate || !updateInfo?.available || updateInfo.mode !== "git"}
              >
                <Download className="h-3.5 w-3.5" />
                {applyingUpdate ? "更新中" : "一键更新"}
              </Button>
            )}
          </div>

          {updateInfo && (
            <div className="border border-rule bg-ink/[0.02] p-3.5 text-[13px]">
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  variant={updateInfo.available ? "warning" : updateInfo.ok ? "success" : "destructive"}
                >
                  {updateInfo.available ? "有新版本" : updateInfo.ok ? "已是最新" : "检查失败"}
                </Badge>
                <Badge variant="secondary">
                  部署方式：{updateInfo.mode === "git" ? "Git" : updateInfo.mode === "docker" ? "Docker" : "未知"}
                </Badge>
                {updateInfo.region && (
                  <Badge variant={updateInfo.region.isChina ? "warning" : "secondary"}>
                    地域：{updateInfo.region.isChina ? "中国大陆" : "境外"}
                    {updateInfo.region.country ? ` · ${updateInfo.region.country}` : ""}
                  </Badge>
                )}
                {updateInfo.mirror && (
                  <Badge variant={updateInfo.mirror.mirror === "atomgit" ? "success" : "secondary"}>
                    更新源：{updateInfo.mirror.mirror === "atomgit" ? "AtomGit（国内）" : updateInfo.mirror.mirror === "github" ? "GitHub" : "自定义"}
                  </Badge>
                )}
                <span className="text-muted">{updateInfo.message}</span>
              </div>
              {updateInfo.region && (
                <div className="mt-2 text-[12px] leading-relaxed text-muted">
                  {updateInfo.region.message}
                  {updateInfo.region.ip ? ` · IP ${updateInfo.region.ip}` : ""}
                  {updateInfo.mirror ? ` · ${updateInfo.mirror.reason}` : ""}
                </div>
              )}
              <div className="mt-2 grid grid-cols-1 gap-1.5 font-mono text-[11px] text-muted sm:grid-cols-2">
                <div className="truncate">仓库：{updateInfo.repoUrl || settings.updateRepoUrl || "-"}</div>
                <div>分支：{updateInfo.branch}</div>
                <div className="truncate" title={updateInfo.currentCommit ?? ""}>
                  当前：{updateInfo.currentCommit?.slice(0, 8) || "-"}
                </div>
                <div className="truncate" title={updateInfo.remoteCommit ?? ""}>
                  远端：{updateInfo.remoteCommit?.slice(0, 8) || "-"}
                </div>
                {updateInfo.remoteMessage && (
                  <div className="truncate sm:col-span-2" title={updateInfo.remoteMessage}>
                    最新提交：{updateInfo.remoteMessage}
                  </div>
                )}
              </div>
              {updateInfo.guidance && (
                <pre className="mt-3 overflow-auto whitespace-pre-wrap break-all border border-rule bg-field p-2.5 font-mono text-[11px] text-muted">
                  {updateInfo.guidance}
                </pre>
              )}
            </div>
          )}

          {updateResult && updateResult.steps.length > 0 && (
            <div className="space-y-2 border border-rule p-3.5">
              {updateResult.steps.map((s, i) => (
                <div key={i} className="text-[13px]">
                  <div className={cn("font-medium", s.ok ? "text-location" : "text-alert")}>
                    {s.ok ? "OK" : "FAIL"} · {s.name}
                  </div>
                  {s.output && (
                    <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all border border-rule bg-field p-2 font-mono text-[11px] text-muted">
                      {s.output.slice(0, 4000)}
                    </pre>
                  )}
                </div>
              ))}
              {updateResult.restartRequired && (
                <p className="text-[12px] text-alert">
                  更新完成，请重启服务（如 systemd / pm2 restart 或重新执行启动命令）后生效。
                </p>
              )}
            </div>
          )}

          {updateResult && updateResult.steps.length === 0 && updateResult.guidance && (
            <div className="border border-rule p-3.5">
              <p className="text-[13px] text-muted">{updateResult.message}</p>
              <pre className="mt-2 overflow-auto whitespace-pre-wrap break-all border border-rule bg-field p-2.5 font-mono text-[11px] text-muted">
                {updateResult.guidance}
              </pre>
            </div>
          )}

          {updateInfo?.mode === "docker" ? (
            <p className="text-[12px] leading-relaxed text-muted">
              检测到 Docker 部署：容器内没有 Git 仓库，无法在容器内自动更新。请在宿主机项目目录执行
              {" "}
              <code className="border border-rule bg-field px-1 py-0.5 font-mono text-[11px]">docker compose build --pull && docker compose up -d</code>
              {" "}
              完成更新。版本对比基于构建时注入的提交号（GIT_COMMIT）。
            </p>
          ) : (
            <p className="text-[12px] leading-relaxed text-muted">
              从部署地域匹配的镜像（国内 AtomGit / 境外 GitHub）拉取指定分支最新代码，随后自动安装依赖并构建。工作区有未提交改动时会中止，避免覆盖你的修改。更新过程会全屏显示进度，完成后服务自动重启。
            </p>
          )}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <Field
              label="更新镜像来源"
              hint="自动：部署在中国大陆时从 AtomGit 更新，境外从 GitHub 更新（检测失败时按国内处理）"
            >
              <Select
                value={settings.updateMirrorSource || "auto"}
                onChange={(e) => set({ updateMirrorSource: e.target.value })}
              >
                <option value="auto">自动（按部署地域）</option>
                <option value="atomgit">强制国内 AtomGit</option>
                <option value="github">强制 GitHub</option>
                <option value="custom">自定义地址（见下方仓库地址）</option>
              </Select>
            </Field>
            <Field label="跟踪分支" hint="默认 main">
              <Input value={settings.updateBranch} onChange={(e) => set({ updateBranch: e.target.value })} />
            </Field>
            <div className="md:col-span-2">
              <Field
                label="仓库地址"
                hint="镜像来源为「自动 / 强制」时可为空；选「自定义地址」时填这里，Docker 部署也用它查询远端版本"
              >
                <Input value={settings.updateRepoUrl} onChange={(e) => set({ updateRepoUrl: e.target.value })} />
              </Field>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Mobile sticky save bar */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-rule bg-panel/95 p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] backdrop-blur-md lg:hidden">
        <Button onClick={save} disabled={saving} size="lg" className="w-full">
          <Save className="h-3.5 w-3.5" />
          {saving ? "保存中" : dirty ? "保存设置（有未保存更改）" : "保存设置"}
        </Button>
      </div>

      {dirty && (
        <div className="pointer-events-none fixed right-4 top-[calc(3.5rem+0.75rem)] z-20 border border-alert/50 bg-alert/10 px-3 py-1 font-mono text-[11px] uppercase tracking-[0.08em] text-alert lg:top-[calc(4rem+0.75rem)]">
          有未保存的更改
        </div>
      )}

      {/* 一键更新：全屏进度，完成后引导刷新；未完成前不可退出 */}
      <UpdateOverlay
        open={updateRun.open}
        steps={updateRun.steps}
        percent={updateRun.percent}
        restarting={updateRun.restarting}
        backOnline={updateRun.backOnline}
        finished={updateRun.finished}
        onReload={() => window.location.reload()}
        onClose={() => setUpdateRun((prev) => ({ ...prev, open: false }))}
      />
    </div>
  );
}
