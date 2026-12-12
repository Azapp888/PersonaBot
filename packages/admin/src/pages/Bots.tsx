import { useEffect, useMemo, useState } from "react";
import { ExternalLink, Plus, RefreshCw, RotateCw, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import type { Bot, BotPlatform, ModelRecord, Persona, PlatformMeta, SearchProviderRecord } from "@/lib/types";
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
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { cn, formatDateTime } from "@/lib/utils";

const stateMap: Record<string, { label: string; variant: any }> = {
  connected: { label: "在线", variant: "success" },
  connecting: { label: "连接中", variant: "warning" },
  reconnecting: { label: "重连中", variant: "warning" },
  error: { label: "异常", variant: "destructive" },
  stopped: { label: "停止", variant: "secondary" },
  disabled: { label: "已停用", variant: "secondary" },
};

const modeLabel: Record<string, string> = {
  gateway: "WebSocket",
  polling: "长轮询",
  socket: "Socket Mode",
  webhook: "HTTP 回调",
};

interface BotForm {
  name: string;
  platform: BotPlatform;
  fields: Record<string, string>;
  personaId: string;
  modelId: string;
  enabled: boolean;
  agentEnabled: boolean;
  proactiveEnabled: boolean;
  proactiveMaxMessages: number;
  searchEnabled: boolean;
  searchProviderId: string;
}

const emptyForm: BotForm = {
  name: "",
  platform: "qq",
  fields: {},
  personaId: "",
  modelId: "",
  enabled: true,
  agentEnabled: false,
  proactiveEnabled: false,
  proactiveMaxMessages: 3,
  searchEnabled: false,
  searchProviderId: "",
};

export function BotsPage() {
  const { push } = useToast();
  const [bots, setBots] = useState<Bot[]>([]);
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [models, setModels] = useState<ModelRecord[]>([]);
  const [searchProviders, setSearchProviders] = useState<SearchProviderRecord[]>([]);
  const [platforms, setPlatforms] = useState<PlatformMeta[]>([]);
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Bot | null>(null);
  const [form, setForm] = useState<BotForm>({ ...emptyForm });
  const [saving, setSaving] = useState(false);

  const load = async () => {
    const [b, p, m, sp, pf] = await Promise.all([
      api.botStatus(),
      api.personas(),
      api.models(),
      api.searchProviders().catch(() => ({ presets: [], providers: [] })),
      api.botPlatforms().catch(() => ({ items: [] })),
    ]);
    setBots(b);
    setPersonas(p);
    setModels(m);
    setSearchProviders(sp.providers);
    setPlatforms(pf.items);
  };

  useEffect(() => {
    load().catch(() => undefined);
    const timer = setInterval(() => load().catch(() => undefined), 10000);
    return () => clearInterval(timer);
  }, []);

  const meta = useMemo(
    () => platforms.find((p) => p.id === form.platform) ?? platforms[0],
    [platforms, form.platform],
  );

  const openCreate = () => {
    setEditing(null);
    setForm({ ...emptyForm, platform: platforms[0]?.id ?? "qq", fields: {} });
    setModalOpen(true);
  };

  const openEdit = (bot: Bot) => {
    setEditing(bot);
    setForm({
      name: bot.name,
      platform: bot.platform,
      fields: bot.appId ? { appId: bot.appId } : {},
      personaId: bot.personaId ?? "",
      modelId: bot.modelId ?? "",
      enabled: bot.enabled,
      agentEnabled: bot.agentEnabled,
      proactiveEnabled: bot.proactiveEnabled,
      proactiveMaxMessages: bot.proactiveMaxMessages,
      searchEnabled: bot.searchEnabled,
      searchProviderId: bot.searchProviderId ?? "",
    });
    setModalOpen(true);
  };

  const pickPlatform = (platform: BotPlatform) => {
    setForm({ ...form, platform, fields: {} });
  };

  const setField = (key: string, value: string) => {
    setForm({ ...form, fields: { ...form.fields, [key]: value } });
  };

  const save = async () => {
    if (!form.name.trim()) {
      push("请填写 Bot 名称", "error");
      return;
    }
    if (meta) {
      for (const field of meta.fields) {
        if (!field.required) continue;
        if (form.fields[field.key]?.trim()) continue;
        if (editing) {
          const configured =
            field.key === "appId"
              ? !!editing.appId
              : field.key === "clientSecret"
                ? editing.clientSecretSet
                : editing.configSet.includes(field.key);
          if (configured) continue;
        }
        push(`${field.label} 必填`, "error");
        return;
      }
    }
    setSaving(true);
    try {
      const payload: any = {
        name: form.name.trim(),
        platform: form.platform,
        fields: form.fields,
        personaId: form.personaId || null,
        modelId: form.modelId || null,
        enabled: form.enabled,
        agentEnabled: form.agentEnabled,
        proactiveEnabled: form.proactiveEnabled,
        proactiveMaxMessages: form.proactiveMaxMessages,
        searchEnabled: form.searchEnabled,
        searchProviderId: form.searchProviderId || null,
      };
      if (editing) {
        await api.updateBot(editing.id, payload);
        push("Bot 已更新", "success");
      } else {
        await api.createBot(payload);
        push("Bot 已创建", "success");
      }
      setModalOpen(false);
      await load();
    } catch (err) {
      push((err as Error).message, "error");
    } finally {
      setSaving(false);
    }
  };

  const callbackUrl =
    editing?.callbackPath && typeof window !== "undefined"
      ? `${window.location.origin}${editing.callbackPath}`
      : null;

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader>
          <CardTitle>支持的机器人平台</CardTitle>
          <Badge variant="secondary">{platforms.length} 家</Badge>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-px border border-rule bg-rule sm:grid-cols-2 xl:grid-cols-3">
            {platforms.map((platform) => (
              <div key={platform.id} className="bg-panel p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span aria-hidden="true" className="flex h-7 w-7 items-center justify-center border border-rule font-mono text-[10px] text-ink">
                      {platform.short}
                    </span>
                    <span className="text-[13px] font-medium text-ink">{platform.label}</span>
                  </div>
                  <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted">
                    {modeLabel[platform.mode] ?? platform.mode}
                  </span>
                </div>
                <p className="mt-1.5 text-[12px] leading-relaxed text-muted">{platform.description}</p>
                <a
                  href={platform.consoleUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-2 inline-flex items-center gap-1 font-mono text-[11px] text-stamp hover:underline"
                >
                  打开平台 <ExternalLink className="h-3 w-3" />
                </a>
              </div>
            ))}
            {platforms.length === 0 && (
              <div className="bg-panel p-4 text-[13px] text-muted">正在读取平台列表…</div>
            )}
          </div>
          <ol className="space-y-1.5 text-[13px] leading-relaxed text-muted">
            <li>1. 点击「新建 Bot」，选择机器人平台。</li>
            <li>2. 按提示填入该平台的凭据，并绑定一个角色人格。</li>
            <li>3. Webhook 平台（飞书 / 钉钉）创建后会在列表里显示回调地址，复制到平台后台即可。</li>
          </ol>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Bot 列表</CardTitle>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                api
                  .reloadBots()
                  .then(load)
                  .then(() => push("已重载网关"))
                  .catch((err) => push((err as Error).message, "error"))
              }
            >
              <RefreshCw className="h-3.5 w-3.5" /> 重载
            </Button>
            <Button size="sm" onClick={openCreate}>
              <Plus className="h-3.5 w-3.5" /> 新建 Bot
            </Button>
          </div>
        </CardHeader>
        <CardContent className="overflow-x-auto p-0">
          <table className="w-full min-w-[1000px] text-[13.5px]">
            <thead>
              <tr className="border-b border-rule text-left">
                <th className="call-label px-4 py-2.5 font-normal">名称</th>
                <th className="call-label px-4 py-2.5 font-normal">平台</th>
                <th className="call-label px-4 py-2.5 font-normal">标识</th>
                <th className="call-label px-4 py-2.5 font-normal">绑定角色</th>
                <th className="call-label px-4 py-2.5 font-normal">使用模型</th>
                <th className="call-label px-4 py-2.5 font-normal">状态</th>
                <th className="call-label px-4 py-2.5 font-normal">启用</th>
                <th className="call-label px-4 py-2.5 font-normal">主动消息</th>
                <th className="call-label px-4 py-2.5 font-normal">联网搜索</th>
                <th className="call-label px-4 py-2.5 font-normal">凭据过期</th>
                <th className="call-label px-4 py-2.5 text-right font-normal">操作</th>
              </tr>
            </thead>
            <tbody>
              {bots.map((bot) => {
                const st = stateMap[bot.gatewayState ?? "stopped"] ?? stateMap.stopped;
                return (
                  <tr key={bot.id} className="border-b border-rule last:border-0">
                    <td className="px-4 py-3 font-medium text-ink">
                      {bot.name}
                      {bot.callbackPath && (
                        <div className="mt-1 max-w-[260px] truncate font-mono text-[10px] text-muted" title={bot.callbackPath}>
                          {bot.callbackPath}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <Badge variant="secondary">{bot.platformLabel}</Badge>
                      <span className="ml-1.5 font-mono text-[10px] uppercase tracking-[0.06em] text-muted">
                        {modeLabel[bot.platformMode] ?? bot.platformMode}
                      </span>
                    </td>
                    <td className="px-4 py-3 font-mono text-[11.5px] text-muted">{bot.appId || "—"}</td>
                    <td className="px-4 py-3">{bot.personaName ?? <span className="text-muted">未绑定</span>}</td>
                    <td className="px-4 py-3 font-mono text-[11.5px]">
                      {bot.modelName ?? <span className="font-sans text-muted">跟随默认</span>}
                    </td>
                    <td className="px-4 py-3">
                      <Badge variant={st.variant}>{st.label}</Badge>
                      {bot.lastError && <div className="mt-1 font-mono text-[10.5px] text-alert">{bot.lastError}</div>}
                    </td>
                    <td className="px-4 py-3">
                      <Switch
                        checked={bot.enabled}
                        onCheckedChange={() =>
                          api
                            .toggleBot(bot.id)
                            .then(load)
                            .catch((err) => push((err as Error).message, "error"))
                        }
                      />
                    </td>
                    <td className="px-4 py-3">
                      {bot.proactiveEnabled ? (
                        <span className="font-mono text-[11px] text-ink">开启 · 每轮 {bot.proactiveMaxMessages} 条</span>
                      ) : (
                        <span className="font-mono text-[11px] text-muted">关闭</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {bot.searchEnabled ? (
                        <span className="font-mono text-[11px] text-ink">
                          {searchProviders.find((p) => p.id === bot.searchProviderId)?.label ?? "自动选择"}
                        </span>
                      ) : (
                        <span className="font-mono text-[11px] text-muted">关闭</span>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] text-muted">{formatDateTime(bot.tokenExpiresAt)}</td>
                    <td className="px-4 py-3">
                      <div className="flex justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            api
                              .restartBot(bot.id)
                              .then(() => push("重启中"))
                              .catch((err) => push((err as Error).message, "error"))
                          }
                          aria-label="重启"
                        >
                          <RotateCw className="h-3.5 w-3.5" />
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => openEdit(bot)}>
                          编辑
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            if (confirm(`确认删除 Bot「${bot.name}」？`))
                              api
                                .deleteBot(bot.id)
                                .then(load)
                                .catch((err) => push((err as Error).message, "error"));
                          }}
                          aria-label="删除"
                        >
                          <Trash2 className="h-3.5 w-3.5 text-alert" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {bots.length === 0 && (
                <tr>
                  <td colSpan={11} className="px-4 py-12 text-center font-mono text-[12px] text-muted">
                    还没有 Bot，点击「新建 Bot」开始接入。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? "编辑 Bot" : "新建 Bot"}
        footer={
          <>
            <Button variant="outline" onClick={() => setModalOpen(false)}>
              取消
            </Button>
            <Button onClick={save} disabled={saving}>
              {saving ? "保存中" : "保存"}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div>
            <Label>机器人平台</Label>
            <div className="mt-1.5 grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              {platforms.map((platform) => {
                const active = platform.id === form.platform;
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
                    <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted">{platform.short}</span>
                    <span className="min-w-0 flex-1 truncate text-[12.5px]">{platform.label}</span>
                  </button>
                );
              })}
            </div>
            {meta && <p className="mt-1.5 text-[12px] leading-relaxed text-muted">{meta.description}</p>}
          </div>

          {meta?.fields.map((field) => {
            const configured =
              editing &&
              (field.key === "appId"
                ? !!editing.appId
                : field.key === "clientSecret"
                  ? editing.clientSecretSet
                  : editing.configSet.includes(field.key));
            const placeholder = configured
              ? "已配置，留空表示不修改"
              : field.placeholder ?? field.label;
            return (
              <div key={field.key}>
                <Label>
                  {field.label}
                  {editing && field.secret && (
                    <span className="normal-case tracking-normal text-muted">（留空表示不修改）</span>
                  )}
                </Label>
                <Input
                  type={field.secret ? "password" : "text"}
                  value={form.fields[field.key] ?? ""}
                  onChange={(e) => setField(field.key, e.target.value)}
                  placeholder={placeholder}
                  autoComplete="off"
                  spellCheck={false}
                />
                {field.help && <p className="mt-1 text-[12px] leading-relaxed text-muted">{field.help}</p>}
              </div>
            );
          })}

          {meta?.notes.length ? (
            <ul className="space-y-1 border-l-[3px] border-rule bg-ink/[0.02] px-3 py-2 text-[12px] leading-relaxed text-muted">
              {meta.notes.map((note) => (
                <li key={note}>· {note}</li>
              ))}
            </ul>
          ) : null}

          {callbackUrl && (
            <div>
              <Label>回调地址（复制到平台后台）</Label>
              <div className="flex items-center gap-2">
                <Input readOnly value={callbackUrl} className="font-mono text-[12px]" />
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    void navigator.clipboard?.writeText(callbackUrl);
                    push("回调地址已复制", "success");
                  }}
                >
                  复制
                </Button>
              </div>
            </div>
          )}

          <div>
            <Label>Bot 名称</Label>
            <Input
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="用于后台识别"
            />
          </div>
          <div>
            <Label>绑定角色</Label>
            <Select value={form.personaId} onChange={(e) => setForm({ ...form, personaId: e.target.value })}>
              <option value="">（不绑定）</option>
              {personas.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label>使用模型</Label>
            <Select value={form.modelId} onChange={(e) => setForm({ ...form, modelId: e.target.value })}>
              <option value="">（跟随默认模型）</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}（{m.provider}/{m.modelId}）
                </option>
              ))}
            </Select>
            <p className="mt-1 text-[12px] leading-relaxed text-muted">
              模型统一在此按 Bot 分配。留空则使用默认模型（模型管理里第一个启用的模型）。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Switch checked={form.enabled} onCheckedChange={(v) => setForm({ ...form, enabled: v })} />
            <span className="text-[13px]">启用该 Bot</span>
          </div>
          <div className="space-y-2 border border-rule bg-ink/[0.02] p-3">
            <div className="flex items-center gap-2">
              <Switch
                checked={form.proactiveEnabled}
                onCheckedChange={(v) => setForm({ ...form, proactiveEnabled: v })}
              />
              <span className="text-[13px] font-medium text-ink">启用主动消息</span>
            </div>
            <p className="text-[12px] leading-relaxed text-muted">
              开启后，该 Bot 会按角色与用户活跃时段主动发起对话。需要用户先与 Bot 对话过一次，系统才能记住投递地址。
            </p>
            <div>
              <Label>每个用户每轮最多主动发送条数</Label>
              <Input
                type="number"
                min={1}
                max={10}
                value={form.proactiveMaxMessages}
                onChange={(e) => {
                  const n = Math.round(Number(e.target.value));
                  setForm({ ...form, proactiveMaxMessages: Number.isFinite(n) ? Math.min(10, Math.max(1, n)) : 3 });
                }}
              />
              <p className="mt-1 text-[12px] leading-relaxed text-muted">
                用户回复后计数重置；范围 1-10，默认 3。
              </p>
            </div>
          </div>
          <div className="space-y-2 border border-rule bg-ink/[0.02] p-3">
            <div className="flex items-center gap-2">
              <Switch checked={form.searchEnabled} onCheckedChange={(v) => setForm({ ...form, searchEnabled: v })} />
              <span className="text-[13px] font-medium text-ink">启用联网搜索</span>
            </div>
            <p className="text-[12px] leading-relaxed text-muted">
              开启后，模型会在遇到新闻、实时数据等需要最新信息的场景时自主调用搜索工具。
            </p>
            <div>
              <Label>搜索提供商</Label>
              <Select
                value={form.searchProviderId}
                onChange={(e) => setForm({ ...form, searchProviderId: e.target.value })}
                disabled={!form.searchEnabled}
              >
                <option value="">（自动选择第一个启用的提供商）</option>
                {searchProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                    {p.enabled ? "" : "（已停用）"}
                  </option>
                ))}
              </Select>
              {searchProviders.length === 0 && (
                <p className="mt-1 text-[12px] leading-relaxed text-alert">
                  还没有配置搜索提供商，请先到「模型管理 → 联网搜索」添加。
                </p>
              )}
            </div>
          </div>
          <div className="space-y-2 border-l-[3px] border-alert bg-alert/10 p-3">
            <div className="flex items-center gap-2">
              <Switch checked={form.agentEnabled} onCheckedChange={(v) => setForm({ ...form, agentEnabled: v })} />
              <span className="text-[13px] font-medium text-ink">启用服务器本地 Agent（可运行 shell 命令）</span>
            </div>
            <p className="text-[12px] leading-relaxed text-alert">
              开启后，该 Bot 可调用服务器本机 shell：用户在聊天里以「/sh 命令」触发，或由模型自主决定执行。
              请仅在可信对话场景下使用，任何能向该 Bot 发消息的人都可能触发命令执行。
            </p>
          </div>
        </div>
      </Modal>
    </div>
  );
}
