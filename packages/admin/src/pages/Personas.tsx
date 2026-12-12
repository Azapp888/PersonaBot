import { useEffect, useRef, useState } from "react";

import { CalendarClock, MessageCircle, Pencil, Plus, RefreshCw, Send, ShieldCheck, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import type { ConsistencyReport, Persona, PersonaCommand, ScheduleSegment, Skill } from "@/lib/types";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Switch,
  Textarea,
} from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";

const emptyPersona: Persona = {
  id: "",
  name: "",
  avatar: "",
  description: "",
  systemPrompt: "",
  personality: { traits: [], speakingStyle: "", catchphrases: [], emotionalTendency: "", canPaint: false },
  skills: [],
  commands: [],
  paintingConfig: { enabled: false, style: "", artistReference: "", characterDna: "" },
  scheduleTemplate: "",
  enabled: true,
  createdAt: 0,
  updatedAt: 0,
};

/**
 * V-13：模拟对话使用「每角色独立」的稳定身份，不再写死 sim-user。
 * 请求同时固定 dryRun=true，服务端不会把模拟内容写进会话 / 统计 / 记忆，
 * 因此这里只用于隔离记忆注入的读取路径，不会污染真实用户数据。
 */
function simUserId(personaId: string): string {
  return `sim-${personaId}`;
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "AbortError" || name === "CanceledError";
}

export function PersonasPage() {
  const { push } = useToast();
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<Persona>({ ...emptyPersona });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [simOpen, setSimOpen] = useState(false);
  const [simPersona, setSimPersona] = useState<Persona | null>(null);
  const [simMessage, setSimMessage] = useState("");
  const [simReply, setSimReply] = useState("");
  const [simLoading, setSimLoading] = useState(false);
  // V-13：模拟流必须可中止；关闭弹窗或切换角色时中断旧流，避免内容串台/继续写库。
  const simAbort = useRef<AbortController | null>(null);

  const stopSim = () => {
    simAbort.current?.abort();
    simAbort.current = null;
    setSimLoading(false);
  };

  useEffect(() => () => stopSim(), []);
  const [schOpen, setSchOpen] = useState(false);
  const [schPersona, setSchPersona] = useState<Persona | null>(null);
  const [schSegments, setSchSegments] = useState<ScheduleSegment[]>([]);
  const [schLoading, setSchLoading] = useState(false);
  const [consistency, setConsistency] = useState<Record<string, ConsistencyReport>>({});
  const [consistencyOpen, setConsistencyOpen] = useState(false);
  const [consistencyPersona, setConsistencyPersona] = useState<Persona | null>(null);

  const load = async () => {
    const [p, s] = await Promise.all([api.personas(), api.skills()]);
    setPersonas(p);
    setSkills(s);
  };

  useEffect(() => {
    load().catch(() => undefined);
  }, []);

  const openCreate = () => {
    setEditingId(null);
    setForm({ ...emptyPersona, personality: { ...emptyPersona.personality }, paintingConfig: { ...emptyPersona.paintingConfig } });
    setModalOpen(true);
  };

  const openEdit = (p: Persona) => {
    setEditingId(p.id);
    setForm(JSON.parse(JSON.stringify(p)));
    setModalOpen(true);
  };

  const save = async () => {
    if (!form.name) {
      push("角色名称必填", "error");
      return;
    }
    setSaving(true);
    try {
      if (editingId) {
        await api.updatePersona(editingId, form);
        push("角色已更新", "success");
      } else {
        await api.createPersona(form);
        push("角色已创建", "success");
      }
      setModalOpen(false);
      await load();
    } catch (err) {
      push((err as Error).message, "error");
    } finally {
      setSaving(false);
    }
  };

  const updateCommand = (i: number, patch: Partial<PersonaCommand>) => {
    const commands = [...form.commands];
    commands[i] = { ...commands[i], ...patch };
    setForm({ ...form, commands });
  };

  const runConsistency = async (p: Persona) => {
    try {
      const report = await api.personaConsistency(p.id);
      setConsistency((prev) => ({ ...prev, [p.id]: report }));
      setConsistencyPersona(p);
      setConsistencyOpen(true);
    } catch (err) {
      push((err as Error).message, "error");
    }
  };

  const runSim = async () => {
    if (!simPersona || !simMessage) return;
    stopSim();
    const controller = new AbortController();
    simAbort.current = controller;
    setSimLoading(true);
    setSimReply("");
    try {
      await api.simulateStream(
        simPersona.id,
        simUserId(simPersona.id),
        simMessage,
        (event) => {
          if (simAbort.current !== controller) return; // 已经切换到新的模拟/关闭弹窗
          if (event.type === "delta") setSimReply(event.text);
          else if (event.type === "done") setSimReply(event.reply);
          else if (event.type === "stop") {
            setSimReply((prev) => (prev ? `${prev}\n\n[已停止：${event.reason}]` : `[已停止：${event.reason}]`));
          }
        },
        controller.signal,
      );
    } catch (err) {
      if (!isAbortError(err) && simAbort.current === controller) {
        setSimReply(`错误：${(err as Error).message}`);
      }
    } finally {
      if (simAbort.current === controller) {
        simAbort.current = null;
        setSimLoading(false);
      }
    }
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>角色列表</CardTitle>
          <Button size="sm" onClick={openCreate}>
            <Plus className="h-3.5 w-3.5" /> 新建角色
          </Button>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {personas.map((p) => (
            <div key={p.id} className="border border-rule bg-paper p-4">
              <div className="flex items-center gap-3">
                {p.avatar ? (
                  <img src={p.avatar} alt={p.name} className="h-10 w-10 rounded-full object-cover" />
                ) : (
                  <div aria-hidden="true" className="flex h-10 w-10 items-center justify-center rounded-full border border-stamp/40 font-display text-[15px] text-stamp">
                    {p.name.slice(0, 1)}
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-display text-[14px] font-medium tracking-[0.02em] text-ink">{p.name}</span>
                    <Badge variant={p.enabled ? "success" : "secondary"}>{p.enabled ? "启用" : "停用"}</Badge>
                  </div>
                  <p className="truncate text-[12px] text-muted">{p.description || "暂无简介"}</p>
                </div>
              </div>
              <div className="mt-3 flex flex-wrap gap-1">
                {(p.personality.traits ?? []).slice(0, 4).map((t, i) => (
                  <Badge key={i} variant="secondary">
                    {t}
                  </Badge>
                ))}
                {(p.skills ?? []).map((s) => {
                  const skill = skills.find((sk) => sk.id === s);
                  return skill ? (
                    <Badge key={s} variant="default">
                      技能: {skill.name}
                    </Badge>
                  ) : null;
                })}
                {p.personality.canPaint && <Badge variant="warning">会画画</Badge>}
                {consistency[p.id] && (
                  <Badge variant={consistency[p.id].score >= 80 ? "success" : consistency[p.id].score >= 50 ? "warning" : "secondary"}>
                    一致性 {consistency[p.id].score}
                  </Badge>
                )}
              </div>
              <div className="mt-4 flex gap-1 border-t border-rule pt-3">
                <Button variant="outline" size="sm" onClick={() => openEdit(p)}>
                  <Pencil className="h-3.5 w-3.5" /> 编辑
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    stopSim();
                    setSimPersona(p);
                    setSimMessage("");
                    setSimReply("");
                    setSimOpen(true);
                  }}
                >
                  <MessageCircle className="h-3.5 w-3.5" /> 模拟
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setSchPersona(p);
                    setSchSegments([]);
                    setSchOpen(true);
                    api
                      .personaSchedule(p.id)
                      .then((s) => setSchSegments(s.segments ?? []))
                      .catch((err) => push((err as Error).message, "error"));
                  }}
                >
                  <CalendarClock className="h-3.5 w-3.5" /> 日程
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => runConsistency(p)}
                >
                  <ShieldCheck className="h-3.5 w-3.5" /> 校验
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    if (confirm(`确认删除角色「${p.name}」？相关记忆与会话也会被删除。`))
                      api
                        .deletePersona(p.id)
                        .then(load)
                        .catch((err) => push((err as Error).message, "error"));
                  }}
                  aria-label="删除"
                >
                  <Trash2 className="h-3.5 w-3.5 text-alert" />
                </Button>
              </div>
            </div>
          ))}
          {personas.length === 0 && <p className="font-mono text-[12px] text-muted">还没有角色，点击「新建角色」开始创建人格。</p>}
        </CardContent>
      </Card>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        size="xl"
        title={editingId ? "编辑角色" : "新建角色"}
        footer={
          <>
            <Button variant="outline" onClick={() => setModalOpen(false)}>
              取消
            </Button>
            <Button onClick={save} disabled={saving}>
              {saving ? "保存中..." : "保存"}
            </Button>
          </>
        }
      >
        <div className="space-y-6">
          <section className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <Label>角色名称</Label>
              <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div>
              <Label>头像 URL</Label>
              <Input value={form.avatar ?? ""} onChange={(e) => setForm({ ...form, avatar: e.target.value })} />
            </div>
            <div className="md:col-span-2">
              <Label>角色简介</Label>
              <Input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
          </section>

          <section>
            <Label>核心人格提示词（System Prompt）</Label>
            <Textarea
              className="min-h-[140px]"
              value={form.systemPrompt}
              onChange={(e) => setForm({ ...form, systemPrompt: e.target.value })}
              placeholder="描述这个角色的身份、背景、与用户的关系。此部分会作为稳定前缀，保持字节级不变以优化缓存。"
            />
          </section>

          <section>
            <Label>日程底稿（可选，固定作息规律）</Label>
            <Textarea
              className="min-h-[110px]"
              value={form.scheduleTemplate}
              onChange={(e) => setForm({ ...form, scheduleTemplate: e.target.value })}
              placeholder="例：就读于XX中学高二，周一到周五 7:30-12:00 上课，12:00-14:00 午休，14:00-17:30 上课，19:00-22:00 晚自习，23:30 睡觉；周末睡懒觉、写作业、出去玩。&#10;留空则由 AI 按角色身份自动编排每日日程。"
            />
            <p className="mt-1 text-[12px] leading-relaxed text-muted">
              每天 0 点会据此生成「今日日程」，角色言行会随当前时段变化，避免身份不一致。
            </p>
          </section>

          <section className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <Label>性格标签（逗号分隔）</Label>
              <Input
                value={form.personality.traits.join(",")}
                onChange={(e) =>
                  setForm({ ...form, personality: { ...form.personality, traits: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) } })
                }
              />
            </div>
            <div>
              <Label>口癖（逗号分隔）</Label>
              <Input
                value={form.personality.catchphrases.join(",")}
                onChange={(e) =>
                  setForm({
                    ...form,
                    personality: { ...form.personality, catchphrases: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) },
                  })
                }
              />
            </div>
            <div>
              <Label>说话风格</Label>
              <Input
                value={form.personality.speakingStyle}
                onChange={(e) => setForm({ ...form, personality: { ...form.personality, speakingStyle: e.target.value } })}
              />
            </div>
            <div>
              <Label>情绪倾向</Label>
              <Input
                value={form.personality.emotionalTendency}
                onChange={(e) => setForm({ ...form, personality: { ...form.personality, emotionalTendency: e.target.value } })}
              />
            </div>
          </section>

          <section>
            <Label>技能插件</Label>
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {skills.map((s) => {
                const checked = form.skills.includes(s.id);
                return (
                  <label key={s.id} className="flex items-center gap-2 border border-rule p-2 text-[13px]">
                    <input
                      type="checkbox"
                      checked={checked}
                      className="accent-stamp"
                      onChange={(e) => {
                        const next = e.target.checked ? [...form.skills, s.id] : form.skills.filter((x) => x !== s.id);
                        setForm({ ...form, skills: next });
                      }}
                    />
                    <span className="font-medium text-ink">{s.name}</span>
                    <Badge variant="secondary">{s.type}</Badge>
                  </label>
                );
              })}
              {skills.length === 0 && <p className="font-mono text-[12px] text-muted">暂无技能，可在「技能」页添加。</p>}
            </div>
          </section>

          <section>
            <div className="mb-2 flex items-center justify-between">
              <Label className="mb-0">命令池</Label>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setForm({ ...form, commands: [...form.commands, { name: "", trigger: "", description: "", prompt: "" }] })}
              >
                <Plus className="h-3.5 w-3.5" /> 添加命令
              </Button>
            </div>
            <div className="space-y-3">
              {form.commands.map((c, i) => (
                <div key={i} className="grid grid-cols-1 gap-2 border border-rule p-3 md:grid-cols-4">
                  <Input placeholder="命令名称" value={c.name} onChange={(e) => updateCommand(i, { name: e.target.value })} />
                  <Input placeholder="触发词" value={c.trigger} onChange={(e) => updateCommand(i, { trigger: e.target.value })} />
                  <Input placeholder="描述" value={c.description} onChange={(e) => updateCommand(i, { description: e.target.value })} />
                  <div className="flex gap-2">
                    <Input placeholder="注入 Prompt" value={c.prompt} onChange={(e) => updateCommand(i, { prompt: e.target.value })} />
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => setForm({ ...form, commands: form.commands.filter((_, idx) => idx !== i) })}
                      aria-label="删除命令"
                    >
                      <Trash2 className="h-3.5 w-3.5 text-alert" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </section>

          <section>
            <div className="mb-2 flex items-center gap-2">
              <Switch
                checked={!!form.personality.canPaint}
                onCheckedChange={(v) => setForm({ ...form, personality: { ...form.personality, canPaint: v } })}
              />
              <Label className="mb-0">该角色会画画</Label>
            </div>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="flex items-center gap-2">
                <Switch
                  checked={form.paintingConfig.enabled}
                  onCheckedChange={(v) => setForm({ ...form, paintingConfig: { ...form.paintingConfig, enabled: v } })}
                />
                <span className="text-sm">启用绘画功能</span>
              </div>
              <div>
                <Label>画风描述</Label>
                <Input
                  value={form.paintingConfig.style}
                  onChange={(e) => setForm({ ...form, paintingConfig: { ...form.paintingConfig, style: e.target.value } })}
                  placeholder="如 日系水彩风格"
                />
              </div>
              <div>
                <Label>画师参考</Label>
                <Input
                  value={form.paintingConfig.artistReference}
                  onChange={(e) => setForm({ ...form, paintingConfig: { ...form.paintingConfig, artistReference: e.target.value } })}
                />
              </div>
              <div>
                <Label>角色外观 DNA</Label>
                <Input
                  value={form.paintingConfig.characterDna}
                  onChange={(e) => setForm({ ...form, paintingConfig: { ...form.paintingConfig, characterDna: e.target.value } })}
                  placeholder="面部特征、发型、服装等固定描述"
                />
              </div>
            </div>
          </section>

          <div className="flex items-center gap-2">
            <Switch checked={form.enabled} onCheckedChange={(v) => setForm({ ...form, enabled: v })} />
            <span className="text-[13px]">启用该角色</span>
          </div>
        </div>
      </Modal>

      <Modal
        open={simOpen}
        onClose={() => {
          stopSim();
          setSimOpen(false);
        }}
        title={`模拟对话 · ${simPersona?.name ?? ""}`}
        size="lg"
      >
        <div className="space-y-3">
          <p className="text-[12px] leading-relaxed text-muted">
            在本地直接与该角色对话，验证人格提示词、记忆注入与当前分配的模型（不需要 QQ 凭据）。
          </p>
          <Textarea value={simMessage} onChange={(e) => setSimMessage(e.target.value)} placeholder="输入你想说的话..." />
          <div className="flex justify-end">
            <Button onClick={runSim} disabled={simLoading || !simMessage}>
              <Send className="h-3.5 w-3.5" /> {simLoading ? "生成中" : "发送"}
            </Button>
          </div>
          {simReply && (
            <div className="border-l-[3px] border-location bg-location/[0.06] p-3 text-[13px] leading-relaxed whitespace-pre-wrap">
              {simReply}
            </div>
          )}
        </div>
      </Modal>

      <Modal
        open={schOpen}
        onClose={() => setSchOpen(false)}
        title={`今日日程 · ${schPersona?.name ?? ""}`}
        size="lg"
        footer={
          <>
            <Button variant="outline" onClick={() => setSchOpen(false)}>
              关闭
            </Button>
            <Button
              variant="outline"
              disabled={schLoading}
              onClick={async () => {
                if (!schPersona) return;
                setSchLoading(true);
                try {
                  await api.updatePersonaSchedule(schPersona.id, "", schSegments);
                  push("日程已保存", "success");
                } catch (e) {
                  push((e as Error).message || "保存失败", "error");
                } finally {
                  setSchLoading(false);
                }
              }}
            >
              保存
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-[12px] leading-relaxed text-muted">
              角色每天 0 点自动生成今日日程，言行会随当前时段变化。也可在此手动调整。
            </p>
            <Button
              size="sm"
              disabled={schLoading || !schPersona}
              onClick={async () => {
                if (!schPersona) return;
                setSchLoading(true);
                try {
                  const s = await api.generatePersonaSchedule(schPersona.id);
                  setSchSegments(s.segments ?? []);
                  push("已重新生成日程", "success");
                } catch (e) {
                  push((e as Error).message || "生成失败", "error");
                } finally {
                  setSchLoading(false);
                }
              }}
            >
              <RefreshCw className="h-3.5 w-3.5" /> {schLoading ? "处理中" : "重新生成"}
            </Button>
          </div>
          {schSegments.length === 0 && (
            <p className="font-mono text-[12px] text-muted">暂无日程，点击「重新生成」让 AI 按角色身份编排今天。</p>
          )}
          <div className="space-y-2">
            {schSegments.map((seg, i) => (
              <div key={i} className="grid grid-cols-[90px_90px_1fr] items-center gap-2">
                <Input
                  value={seg.start}
                  onChange={(e) => {
                    const next = [...schSegments];
                    next[i] = { ...next[i], start: e.target.value };
                    setSchSegments(next);
                  }}
                />
                <Input
                  value={seg.end}
                  onChange={(e) => {
                    const next = [...schSegments];
                    next[i] = { ...next[i], end: e.target.value };
                    setSchSegments(next);
                  }}
                />
                <Input
                  value={seg.activity}
                  onChange={(e) => {
                    const next = [...schSegments];
                    next[i] = { ...next[i], activity: e.target.value };
                    setSchSegments(next);
                  }}
                />
              </div>
            ))}
          </div>
        </div>
      </Modal>

      <Modal
        open={consistencyOpen}
        onClose={() => setConsistencyOpen(false)}
        title={`人格一致性校验 · ${consistencyPersona?.name ?? ""}`}
        footer={
          <Button variant="outline" onClick={() => setConsistencyOpen(false)}>
            关闭
          </Button>
        }
      >
        {(() => {
          const report = consistencyPersona ? consistency[consistencyPersona.id] : null;
          if (!report) return <p className="font-mono text-[12px] text-muted">暂无结果</p>;
          const listClass = (level: string) =>
            level === "error" ? "text-alert" : level === "warning" ? "text-stamp" : "text-muted";
          const levelLabel = (level: string) => (level === "error" ? "错误" : level === "warning" ? "警告" : "提示");
          return (
            <div className="space-y-3">
              <div className="flex items-center gap-4 border border-rule px-4 py-3">
                <span className="font-display text-[28px] leading-none text-ink">{report.score}</span>
                <div className="font-mono text-[11.5px] text-muted">
                  <div>综合一致性分（0-100）</div>
                  <div>
                    错误 {report.errors} · 警告 {report.warnings} · 提示 {report.issues.length - report.errors - report.warnings}
                  </div>
                </div>
              </div>
              {report.issues.length === 0 ? (
                <p className="py-4 text-center font-mono text-[12px] text-muted">设定自洽，未发现问题</p>
              ) : (
                <div className="space-y-2">
                  {report.issues.map((issue, i) => (
                    <div key={i} className="border-b border-rule pb-2 last:border-b-0">
                      <div className="flex items-baseline gap-2">
                        <span className={`font-mono text-[11px] ${listClass(issue.level)}`}>[{levelLabel(issue.level)}]</span>
                        <span className="text-[13px] text-ink">{issue.message}</span>
                      </div>
                      {issue.hint && <p className="mt-0.5 pl-10 text-[12px] text-muted">{issue.hint}</p>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })()}
      </Modal>
    </div>
  );
}
