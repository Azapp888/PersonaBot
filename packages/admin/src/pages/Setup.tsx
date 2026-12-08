import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Loader2,
  LogOut,
  Search,
  ShieldCheck,
} from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useSetup } from "@/lib/setup";
import { useToast } from "@/components/ui/toast";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input, Label, Select, Textarea } from "@/components/ui/primitives";
import { ModelIcon } from "@/components/ModelIcon";
import { cn } from "@/lib/utils";
import type {
  BotPlatform,
  DiscoveredModel,
  ModelRecord,
  Persona,
  PlatformMeta,
  SetupPreset,
} from "@/lib/types";

type StepKey = "security" | "provider" | "model" | "persona" | "platform" | "done";

const STEPS: { key: StepKey; code: string; label: string; hint: string }[] = [
  { key: "security", code: "01", label: "安全基线", hint: "确认密钥不是默认值" },
  { key: "provider", code: "02", label: "模型提供商", hint: "填密钥并检测模型" },
  { key: "model", code: "03", label: "启用模型", hint: "挑日常对话用的模型" },
  { key: "persona", code: "04", label: "首个角色", hint: "给 Bot 一个人格" },
  { key: "platform", code: "05", label: "接入平台", hint: "选一家机器人并填凭据" },
  { key: "done", code: "06", label: "完成", hint: "进入后台" },
];

/** 检测到大量模型时，默认预选几个常见的对话模型，避免让用户从零开始勾选。 */
const RECOMMEND = /chat|gpt-4|gpt-4o|claude|deepseek|glm-4|qwen|gemini|moonshot|kimi|llama/i;

function Brand() {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <span className="font-display text-[19px] font-semibold uppercase tracking-[0.08em] text-ink">
        Persona<span className="text-stamp">Bot</span>
      </span>
      <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted">Initial Setup · 初始化引导</span>
    </div>
  );
}

function StepRail({ index }: { index: number }) {
  return (
    <ol className="space-y-0">
      {STEPS.map((step, i) => {
        const done = i < index;
        const active = i === index;
        return (
          <li
            key={step.key}
            className={cn(
              "flex items-start gap-3 border-l-2 py-2.5 pl-3 pr-2 transition-colors",
              active ? "border-stamp bg-ink/[0.04]" : "border-rule",
            )}
          >
            <span
              className={cn(
                "mt-[1px] flex h-5 w-5 shrink-0 items-center justify-center border font-mono text-[10px]",
                done
                  ? "border-location/50 text-location"
                  : active
                    ? "border-stamp text-stamp"
                    : "border-rule text-muted",
              )}
            >
              {done ? <Check className="h-3 w-3" /> : step.code}
            </span>
            <span className="min-w-0">
              <span
                className={cn(
                  "block text-[13px] leading-tight",
                  active ? "font-medium text-ink" : done ? "text-ink/70" : "text-muted",
                )}
              >
                {step.label}
              </span>
              <span className="mt-0.5 block text-[11px] leading-snug text-muted">{step.hint}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export function SetupPage() {
  const { status, refresh, complete, begin, loading } = useSetup();
  const { username, logout } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();

  const [index, setIndex] = useState(0);
  const [ackSecurity, setAckSecurity] = useState(false);

  const [presets, setPresets] = useState<SetupPreset[]>([]);
  const [vendor, setVendor] = useState("deepseek");
  const [apiBase, setApiBase] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [discovered, setDiscovered] = useState<DiscoveredModel[] | null>(null);

  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [modelQuery, setModelQuery] = useState("");
  const [savingModels, setSavingModels] = useState(false);

  const [personaName, setPersonaName] = useState("");
  const [personaPrompt, setPersonaPrompt] = useState("");
  const [savingPersona, setSavingPersona] = useState(false);

  const [platforms, setPlatforms] = useState<PlatformMeta[]>([]);
  const [platformId, setPlatformId] = useState<BotPlatform>("qq");
  const [platformFields, setPlatformFields] = useState<Record<string, string>>({});
  const [botName, setBotName] = useState("");
  const [botPersonaId, setBotPersonaId] = useState("");
  const [botModelId, setBotModelId] = useState("");
  const [availablePersonas, setAvailablePersonas] = useState<Persona[]>([]);
  const [availableModels, setAvailableModels] = useState<ModelRecord[]>([]);
  const [savingBot, setSavingBot] = useState(false);

  const [finishing, setFinishing] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const res = await api.setupPresets();
        setPresets(res.items);
        const first = res.items.find((p) => p.vendor === "deepseek") ?? res.items[0];
        if (first) {
          setVendor(first.vendor);
          setApiBase(first.apiBase);
        }
      } catch {
        // 预设拉不到时仍可手填 Base URL，不阻塞引导
      }
    })();
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const res = await api.botPlatforms();
        setPlatforms(res.items);
        if (res.items[0]) setPlatformId(res.items[0].id);
      } catch {
        // 平台列表拉取失败时仍可用 QQ 默认值继续
      }
    })();
  }, []);

  // 进入「接入平台」步骤时加载角色 / 模型，供绑定选择。
  useEffect(() => {
    if (index !== 4) return;
    void (async () => {
      try {
        const [ps, ms] = await Promise.all([api.personas(), api.models()]);
        setAvailablePersonas(ps);
        setAvailableModels(ms);
        setBotPersonaId((cur) => cur || ps[0]?.id || "");
      } catch {
        // 读取失败不阻塞接入，允许稍后在 Bot 管理里补
      }
    })();
  }, [index]);

  // 一进引导就把状态固化为 pending：否则启用第一个模型后会被「老库已完成」的兼容逻辑踢出引导。
  useEffect(() => {
    void begin();
  }, [begin]);

  const security = status?.security;
  const issues = security?.issues ?? [];
  const secure = issues.length === 0;
  const counts = status?.counts;

  const pickVendor = (preset: SetupPreset) => {
    setVendor(preset.vendor);
    setApiBase(preset.apiBase);
    setDiscovered(null);
    setDiscoverError(null);
    setApiKey("");
  };

  const runDiscover = useCallback(async () => {
    setDiscovering(true);
    setDiscoverError(null);
    try {
      const res = await api.discoverProvider({
        provider: vendor,
        apiKey: apiKey.trim() || undefined,
        apiBase: apiBase.trim() || undefined,
      });
      setDiscovered(res.models);
      const recommended = res.models.filter((m) => RECOMMEND.test(m.id)).slice(0, 3);
      const preselect = recommended.length > 0 ? recommended : res.models.slice(0, 1);
      const next: Record<string, boolean> = {};
      for (const m of preselect) next[m.id] = true;
      setSelected(next);
      toast.push(`检测到 ${res.models.length} 个可用模型`, "success");
    } catch (err) {
      setDiscoverError((err as Error).message);
    } finally {
      setDiscovering(false);
    }
  }, [apiBase, apiKey, toast, vendor]);

  const selectedIds = useMemo(() => Object.keys(selected).filter((id) => selected[id]), [selected]);
  const filtered = useMemo(() => {
    if (!discovered) return [];
    const q = modelQuery.trim().toLowerCase();
    return q ? discovered.filter((m) => m.id.toLowerCase().includes(q)) : discovered;
  }, [discovered, modelQuery]);

  const saveModels = async () => {
    if (selectedIds.length === 0) {
      setIndex(3);
      return;
    }
    setSavingModels(true);
    try {
      await api.createModelsBatch({
        provider: vendor,
        models: selectedIds.map((id) => ({ modelId: id, name: id })),
        apiKey: apiKey.trim() || undefined,
        apiBase: apiBase.trim() || undefined,
        enabled: true,
      });
      const next = await refresh();
      toast.push(`已启用 ${selectedIds.length} 个模型`, "success");
      setIndex(next && next.counts.personas > 0 ? 4 : 3);
    } catch (err) {
      toast.push((err as Error).message, "error");
    } finally {
      setSavingModels(false);
    }
  };

  const savePersona = async () => {
    if (!personaName.trim()) {
      setIndex(4);
      return;
    }
    setSavingPersona(true);
    try {
      await api.createPersona({ name: personaName.trim(), systemPrompt: personaPrompt.trim() });
      await refresh();
      toast.push("角色已创建", "success");
      setIndex(4);
    } catch (err) {
      toast.push((err as Error).message, "error");
    } finally {
      setSavingPersona(false);
    }
  };

  const platformMeta = useMemo(
    () => platforms.find((p) => p.id === platformId) ?? platforms[0],
    [platforms, platformId],
  );

  const pickPlatform = (id: BotPlatform) => {
    setPlatformId(id);
    setPlatformFields({});
  };

  const saveBot = async () => {
    const meta = platformMeta;
    if (meta) {
      for (const field of meta.fields) {
        if (!field.required) continue;
        if (platformFields[field.key]?.trim()) continue;
        toast.push(`${field.label} 必填`, "error");
        return;
      }
    }
    setSavingBot(true);
    try {
      await api.createBot({
        name: botName.trim() || meta?.label || "我的 Bot",
        platform: platformId,
        fields: platformFields,
        personaId: botPersonaId || null,
        modelId: botModelId || null,
        enabled: true,
      });
      await refresh();
      toast.push("Bot 已创建", "success");
      setIndex(5);
    } catch (err) {
      toast.push((err as Error).message, "error");
    } finally {
      setSavingBot(false);
    }
  };

  const finish = async () => {
    setFinishing(true);
    try {
      await complete();
      navigate("/", { replace: true });
    } catch (err) {
      toast.push((err as Error).message, "error");
      setFinishing(false);
    }
  };

  const skipAll = async () => {
    try {
      await complete();
      toast.push("已跳过引导，可随时在「系统设置」重新打开", "success");
      navigate("/", { replace: true });
    } catch (err) {
      toast.push((err as Error).message, "error");
    }
  };

  const handleLogout = async () => {
    await logout();
    navigate("/login", { replace: true });
  };

  const step = STEPS[index];

  return (
    <div className="min-h-screen bg-paper">
      <header className="sticky top-0 z-30 border-b border-rule bg-paper/95 backdrop-blur">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-3 md:px-6">
          <Brand />
          <div className="flex items-center gap-2">
            <span className="hidden font-mono text-[11px] uppercase tracking-[0.1em] text-muted sm:inline">
              步骤 {step.code} / {STEPS.length.toString().padStart(2, "0")}
            </span>
            <Button variant="ghost" size="sm" onClick={skipAll} disabled={finishing}>
              跳过引导
            </Button>
            <Button variant="outline" size="sm" onClick={handleLogout} title={username ?? "admin"}>
              <LogOut className="h-3.5 w-3.5" /> 退出
            </Button>
          </div>
        </div>
      </header>

      <div className="mx-auto grid max-w-5xl gap-6 px-4 py-6 md:px-6 lg:grid-cols-[196px_1fr]">
        <aside className="lg:sticky lg:top-[4.5rem] lg:self-start">
          <StepRail index={index} />
          {counts && (
            <div className="mt-4 border-t border-rule pt-3 font-mono text-[11px] uppercase tracking-[0.08em] text-muted">
              已配 {counts.modelsEnabled} 模型 · {counts.personas} 角色 · {counts.bots} Bot
            </div>
          )}
        </aside>

        <main className="min-w-0 animate-in">
          {loading && !status ? (
            <div className="flex min-h-[40vh] items-center justify-center text-sm text-muted">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 正在读取初始化状态
            </div>
          ) : index === 0 ? (
            <Card>
              <CardHeader>
                <CardTitle>安全基线</CardTitle>
                <Badge variant={secure ? "success" : "warning"}>
                  {secure ? "已通过" : `${issues.length} 项待加固`}
                </Badge>
              </CardHeader>
              <CardContent className="space-y-4">
                <p className="text-[13px] leading-relaxed text-muted">
                  以下配置来自 <span className="font-mono text-ink">.env</span>，需要改完文件后重启服务才生效；
                  生产环境（<span className="font-mono">NODE_ENV=production</span>）若仍是默认值会拒绝启动。
                </p>

                {secure ? (
                  <div className="flex items-start gap-2 border-l-[3px] border-location bg-location/[0.06] px-3 py-2.5">
                    <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-location" />
                    <span className="text-[13px] leading-relaxed text-ink">
                      三个密钥均已自定义，可以直接开始配置模型。
                    </span>
                  </div>
                ) : (
                  <ul className="space-y-2">
                    {issues.map((issue) => (
                      <li key={issue} className="flex items-start gap-2 border-l-[3px] border-alert bg-alert/[0.07] px-3 py-2">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-alert" />
                        <span className="text-[13px] leading-relaxed text-ink">{issue}</span>
                      </li>
                    ))}
                  </ul>
                )}

                {!secure && (
                  <>
                    <div className="border border-rule bg-field px-3 py-2.5 font-mono text-[11px] leading-relaxed text-muted">
                      ADMIN_PASSWORD=一个够长的密码
                      <br />
                      JWT_SECRET=$(openssl rand -hex 32)
                      <br />
                      ENCRYPTION_KEY=$(openssl rand -hex 32)
                    </div>
                    <label className="flex cursor-pointer items-start gap-2 text-[13px] leading-relaxed text-ink">
                      <input
                        type="checkbox"
                        checked={ackSecurity}
                        onChange={(e) => setAckSecurity(e.target.checked)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[hsl(var(--stamp))]"
                      />
                      我已了解，稍后自行修改 .env 并重启
                    </label>
                  </>
                )}

                <div className="flex items-center justify-between border-t border-rule pt-4">
                  <span className="font-mono text-[11px] uppercase tracking-[0.1em] text-muted">
                    下一步：接入模型
                  </span>
                  <Button onClick={() => setIndex(1)} disabled={!secure && !ackSecurity}>
                    继续 <ArrowRight className="h-4 w-4" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : index === 1 ? (
            <Card>
              <CardHeader>
                <CardTitle>模型提供商</CardTitle>
                <Badge variant="secondary">{presets.length} 个预设</Badge>
              </CardHeader>
              <CardContent className="space-y-4">
                <p className="text-[13px] leading-relaxed text-muted">
                  选择厂商并填入 API Key，检测通过的模型会在下一步加入列表。密钥加密落库，接口只回传「是否已配置」。
                </p>

                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {presets.map((preset) => {
                    const active = preset.vendor === vendor;
                    return (
                      <button
                        key={preset.vendor}
                        type="button"
                        onClick={() => pickVendor(preset)}
                        className={cn(
                          "flex items-center gap-2 border px-2.5 py-2 text-left transition-colors",
                          active
                            ? "border-stamp bg-stamp/[0.06] text-ink"
                            : "border-rule text-ink/80 hover:border-ink/30 hover:bg-ink/[0.03]",
                        )}
                      >
                        <ModelIcon modelId={preset.vendor} name={preset.label} providerName={preset.vendor} size={15} />
                        <span className="min-w-0 flex-1 truncate text-[12.5px]">{preset.label}</span>
                        {active && <Check className="h-3.5 w-3.5 shrink-0 text-stamp" />}
                      </button>
                    );
                  })}
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="sm:col-span-2">
                    <Label htmlFor="setup-base">API Base</Label>
                    <Input
                      id="setup-base"
                      value={apiBase}
                      onChange={(e) => setApiBase(e.target.value)}
                      placeholder="https://api.deepseek.com/v1"
                      spellCheck={false}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <Label htmlFor="setup-key">API Key</Label>
                    <Input
                      id="setup-key"
                      type="password"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder={vendor === "mock" ? "Mock 提供商无需密钥" : "sk-..."}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </div>
                </div>

                {discoverError && (
                  <div className="border-l-[3px] border-alert bg-alert/10 px-3 py-2 text-[13px] leading-relaxed text-alert">
                    {discoverError}
                  </div>
                )}

                {discovered && (
                  <div className="flex items-center gap-2 border-l-[3px] border-location bg-location/[0.06] px-3 py-2 text-[13px] text-ink">
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-location" />
                    检测到 {discovered.length} 个可用模型，可以去下一步挑选。
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-rule pt-4">
                  <Button variant="ghost" onClick={() => setIndex(0)}>
                    <ArrowLeft className="h-4 w-4" /> 上一步
                  </Button>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="outline" onClick={() => setIndex(3)}>
                      稍后再配
                    </Button>
                    {discovered ? (
                      <Button onClick={() => setIndex(2)}>
                        挑选模型 <ArrowRight className="h-4 w-4" />
                      </Button>
                    ) : (
                      <Button onClick={runDiscover} disabled={discovering || (vendor !== "mock" && !apiKey.trim())}>
                        {discovering && <Loader2 className="h-4 w-4 animate-spin" />}
                        {discovering ? "检测中" : "检测可用模型"}
                      </Button>
                    )}
                  </div>
                </div>
              </CardContent>
            </Card>
          ) : index === 2 ? (
            <Card>
              <CardHeader>
                <CardTitle>启用模型</CardTitle>
                <Badge variant="secondary">已选 {selectedIds.length}</Badge>
              </CardHeader>
              <CardContent className="space-y-3">
                {!discovered || discovered.length === 0 ? (
                  <div className="space-y-3">
                    <p className="text-[13px] leading-relaxed text-muted">
                      还没有检测到模型。可以回到上一步点「检测可用模型」，也可以先跳过，稍后在「模型管理」里配置。
                    </p>
                    <Button variant="outline" onClick={() => setIndex(1)}>
                      <ArrowLeft className="h-4 w-4" /> 回到提供商
                    </Button>
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="relative min-w-[180px] flex-1">
                        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
                        <Input
                          value={modelQuery}
                          onChange={(e) => setModelQuery(e.target.value)}
                          placeholder="搜索模型 ID"
                          className="pl-8"
                        />
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          const next: Record<string, boolean> = {};
                          for (const m of filtered) next[m.id] = true;
                          setSelected(next);
                        }}
                      >
                        全选
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => setSelected({})}>
                        清空
                      </Button>
                    </div>

                    <div className="max-h-[46vh] divide-y divide-rule overflow-y-auto border border-rule">
                      {filtered.map((model) => {
                        const checked = !!selected[model.id];
                        return (
                          <button
                            key={model.id}
                            type="button"
                            role="checkbox"
                            aria-checked={checked}
                            onClick={() => setSelected((prev) => ({ ...prev, [model.id]: !prev[model.id] }))}
                            className={cn(
                              "flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors",
                              checked ? "bg-stamp/[0.05]" : "hover:bg-ink/[0.03]",
                            )}
                          >
                            <span
                              className={cn(
                                "flex h-4 w-4 shrink-0 items-center justify-center border",
                                checked ? "border-stamp bg-stamp text-white" : "border-rule",
                              )}
                            >
                              {checked && <Check className="h-3 w-3" />}
                            </span>
                            <ModelIcon modelId={model.id} providerName={vendor} size={14} />
                            <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-ink">{model.id}</span>
                            {model.ownedBy && (
                              <span className="hidden shrink-0 font-mono text-[10px] uppercase tracking-[0.08em] text-muted sm:inline">
                                {model.ownedBy}
                              </span>
                            )}
                          </button>
                        );
                      })}
                      {filtered.length === 0 && (
                        <div className="px-3 py-6 text-center text-[13px] text-muted">没有匹配的模型</div>
                      )}
                    </div>
                  </>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-rule pt-4">
                  <Button variant="ghost" onClick={() => setIndex(1)}>
                    <ArrowLeft className="h-4 w-4" /> 上一步
                  </Button>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="outline" onClick={() => setIndex(3)}>
                      跳过
                    </Button>
                    <Button onClick={saveModels} disabled={savingModels}>
                      {savingModels && <Loader2 className="h-4 w-4 animate-spin" />}
                      {selectedIds.length > 0 ? `启用 ${selectedIds.length} 个模型` : "跳过这一项"}
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          ) : index === 3 ? (
            <Card>
              <CardHeader>
                <CardTitle>首个角色</CardTitle>
                <Badge variant="secondary">可跳过</Badge>
              </CardHeader>
              <CardContent className="space-y-4">
                <p className="text-[13px] leading-relaxed text-muted">
                  角色就是 Bot 的人格。名字和一段人设提示词足够开工，性格、技能、绘画等细节可以之后在「角色管理」里补。
                </p>
                <div>
                  <Label htmlFor="setup-persona-name">角色名称</Label>
                  <Input
                    id="setup-persona-name"
                    value={personaName}
                    onChange={(e) => setPersonaName(e.target.value)}
                    placeholder="例如：夜班的电台主持人"
                    maxLength={80}
                  />
                </div>
                <div>
                  <Label htmlFor="setup-persona-prompt">人设提示词</Label>
                  <Textarea
                    id="setup-persona-prompt"
                    value={personaPrompt}
                    onChange={(e) => setPersonaPrompt(e.target.value)}
                    placeholder={"你是……\n说话方式：……\n口头禅：……\n不会做的事：……"}
                    className="min-h-[140px] font-mono text-[12.5px]"
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-rule pt-4">
                  <Button variant="ghost" onClick={() => setIndex(2)}>
                    <ArrowLeft className="h-4 w-4" /> 上一步
                  </Button>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="outline" onClick={() => setIndex(4)}>
                      跳过
                    </Button>
                    <Button onClick={savePersona} disabled={savingPersona}>
                      {savingPersona && <Loader2 className="h-4 w-4 animate-spin" />}
                      {personaName.trim() ? "创建并继续" : "继续"}
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          ) : index === 4 ? (
            <Card>
              <CardHeader>
                <CardTitle>接入平台</CardTitle>
                <Badge variant="secondary">可跳过</Badge>
              </CardHeader>
              <CardContent className="space-y-4">
                <p className="text-[13px] leading-relaxed text-muted">
                  选择一个机器人平台并填入凭据，创建完成后即可用对应 App 和你的角色聊天。
                  支持 QQ、Telegram、Discord、Slack、飞书、钉钉；其余平台可以之后在「Bot 管理」里继续添加。
                </p>

                <div>
                  <Label>机器人平台</Label>
                  <div className="mt-1.5 grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                    {platforms.map((platform) => {
                      const active = platform.id === platformId;
                      return (
                        <button
                          key={platform.id}
                          type="button"
                          onClick={() => pickPlatform(platform.id)}
                          className={cn(
                            "flex items-center gap-2 border px-2.5 py-2 text-left transition-colors",
                            active
                              ? "border-stamp bg-stamp/[0.06] text-ink"
                              : "border-rule text-ink/80 hover:border-ink/30 hover:bg-ink/[0.03]",
                          )}
                        >
                          <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted">
                            {platform.short}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-[12.5px]">{platform.label}</span>
                          {active && <Check className="h-3.5 w-3.5 shrink-0 text-stamp" />}
                        </button>
                      );
                    })}
                  </div>
                  {platformMeta && (
                    <p className="mt-1.5 text-[12px] leading-relaxed text-muted">{platformMeta.description}</p>
                  )}
                </div>

                {platformMeta?.fields.map((field) => (
                  <div key={field.key}>
                    <Label htmlFor={`setup-platform-${field.key}`}>{field.label}</Label>
                    <Input
                      id={`setup-platform-${field.key}`}
                      type={field.secret ? "password" : "text"}
                      value={platformFields[field.key] ?? ""}
                      onChange={(e) =>
                        setPlatformFields((prev) => ({ ...prev, [field.key]: e.target.value }))
                      }
                      placeholder={field.placeholder ?? field.label}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    {field.help && <p className="mt-1 text-[12px] leading-relaxed text-muted">{field.help}</p>}
                  </div>
                ))}

                {platformMeta?.notes.length ? (
                  <ul className="space-y-1 border-l-[3px] border-rule bg-ink/[0.02] px-3 py-2 text-[12px] leading-relaxed text-muted">
                    {platformMeta.notes.map((note) => (
                      <li key={note}>· {note}</li>
                    ))}
                  </ul>
                ) : null}

                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <Label htmlFor="setup-bot-name">Bot 名称</Label>
                    <Input
                      id="setup-bot-name"
                      value={botName}
                      onChange={(e) => setBotName(e.target.value)}
                      placeholder="用于后台识别，可留空"
                    />
                  </div>
                  <div>
                    <Label htmlFor="setup-bot-persona">绑定角色</Label>
                    <Select
                      id="setup-bot-persona"
                      value={botPersonaId}
                      onChange={(e) => setBotPersonaId(e.target.value)}
                    >
                      <option value="">（不绑定）</option>
                      {availablePersonas.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div className="sm:col-span-2">
                    <Label htmlFor="setup-bot-model">使用模型</Label>
                    <Select id="setup-bot-model" value={botModelId} onChange={(e) => setBotModelId(e.target.value)}>
                      <option value="">（跟随默认模型）</option>
                      {availableModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}（{m.provider}/{m.modelId}）
                        </option>
                      ))}
                    </Select>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-rule pt-4">
                  <Button variant="ghost" onClick={() => setIndex(3)}>
                    <ArrowLeft className="h-4 w-4" /> 上一步
                  </Button>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="outline" onClick={() => setIndex(5)}>
                      跳过
                    </Button>
                    <Button onClick={saveBot} disabled={savingBot}>
                      {savingBot && <Loader2 className="h-4 w-4 animate-spin" />}
                      创建 Bot 并继续
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          ) : (
            <Card>
              <CardHeader>
                <CardTitle>初始化完成</CardTitle>
                <Badge variant="success">Ready</Badge>
              </CardHeader>
              <CardContent className="space-y-4">
                <p className="text-[13px] leading-relaxed text-muted">
                  配置已落库，可以开始用了。剩下的事随时可以在后台完成。
                </p>

                <div className="grid grid-cols-2 gap-px border border-rule bg-rule sm:grid-cols-4">
                  {[
                    { label: "提供商", value: counts?.providers ?? 0 },
                    { label: "模型", value: counts?.models ?? 0 },
                    { label: "已启用", value: counts?.modelsEnabled ?? 0 },
                    { label: "角色", value: counts?.personas ?? 0 },
                    { label: "Bot", value: counts?.bots ?? 0 },
                  ].map((item) => (
                    <div key={item.label} className="bg-panel px-3 py-3">
                      <div className="font-display text-[22px] leading-none text-ink">{item.value}</div>
                      <div className="mt-1 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">{item.label}</div>
                    </div>
                  ))}
                </div>

                <ul className="space-y-2 text-[13px] leading-relaxed text-ink">
                  <li className="flex gap-2">
                    <span className="font-mono text-[11px] text-stamp">01</span>
                    去「Bot 管理」检查刚接入的平台凭据，Webhook 平台记得把回调地址填到平台后台。
                  </li>
                  <li className="flex gap-2">
                    <span className="font-mono text-[11px] text-stamp">02</span>
                    在「角色管理」里完善性格、技能与命令池，记忆会随聊天自动分层生成。
                  </li>
                  <li className="flex gap-2">
                    <span className="font-mono text-[11px] text-stamp">03</span>
                    若刚才跳过了安全基线，记得改完 .env 的密钥再重启。
                  </li>
                </ul>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-rule pt-4">
                  <Button variant="ghost" onClick={() => setIndex(4)}>
                    <ArrowLeft className="h-4 w-4" /> 上一步
                  </Button>
                  <Button size="lg" onClick={finish} disabled={finishing}>
                    {finishing && <Loader2 className="h-4 w-4 animate-spin" />}
                    进入后台 <ArrowRight className="h-4 w-4" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}
        </main>
      </div>
    </div>
  );
}
