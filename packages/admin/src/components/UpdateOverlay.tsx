import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, CircleDashed, Download, RefreshCw, ServerCrash, XCircle } from "lucide-react";
import { Button } from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
/**
 * 一键更新的全屏进度遮罩。
 *
 * 设计要求（用户明确提出）：
 * - 点击「更新」后全屏显示，**不可退出**（没有关闭按钮，Esc / 点击背景都不关）；
 * - 一直等到下载 + 安装 + 构建完成；
 * - 完成后服务自动重启，前端检测到断线/恢复后**引导用户刷新网页**；
 * - 只有成功引导刷新，或彻底失败时才允许退出。
 */

export interface UpdateProgressStep {
  step: string;
  name: string;
  status: "start" | "ok" | "fail" | "skip";
  message?: string;
  percent?: number;
}

export interface UpdateOverlayProps {
  open: boolean;
  steps: UpdateProgressStep[];
  percent: number;
  /** 已进入「等待服务重启」阶段。 */
  restarting: boolean;
  /** 服务已恢复（重启后能重新访问）。 */
  backOnline: boolean;
  /** 更新最终是否成功（失败时允许退出）。 */
  finished: false | { ok: boolean; message: string };
  onReload: () => void;
  onClose: () => void;
}

/** 步骤顺序固定，后端没推送的步骤显示为待执行，避免进度条跳来跳去。 */
const STEP_ORDER = ["region", "mirror", "workspace", "fetch", "pull", "install", "build", "restart"];
const STEP_LABEL: Record<string, string> = {
  region: "检测部署地域",
  mirror: "选择更新镜像",
  workspace: "检查工作区",
  fetch: "拉取远端信息",
  pull: "合入新代码",
  install: "安装依赖",
  build: "构建",
  restart: "重启服务",
};

export function UpdateOverlay({
  open,
  steps,
  percent,
  restarting,
  backOnline,
  finished,
  onReload,
  onClose,
}: UpdateOverlayProps) {
  const [elapsed, setElapsed] = useState(0);
  const startedAt = useRef<number | null>(null);

  useEffect(() => {
    if (!open) {
      startedAt.current = null;
      setElapsed(0);
      return;
    }
    if (startedAt.current === null) startedAt.current = Date.now();
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - (startedAt.current ?? Date.now())) / 1000)), 1000);
    return () => clearInterval(id);
  }, [open]);

  // 更新期间禁止滚动背景，并在 Esc 上拦住默认行为（不可退出）。
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const blockEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    // 未完成时连刷新都劝一下（beforeunload 由浏览器弹出确认）
    const warnUnload = (e: BeforeUnloadEvent) => {
      if (!finished && !backOnline) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("keydown", blockEsc, true);
    window.addEventListener("beforeunload", warnUnload);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", blockEsc, true);
      window.removeEventListener("beforeunload", warnUnload);
    };
  }, [open, finished, backOnline]);

  const byStep = useMemo(() => {
    const map = new Map<string, UpdateProgressStep>();
    for (const s of steps) {
      const prev = map.get(s.step);
      // 同一 步骤可能多次推送：ok/fail 优先于 start
      if (!prev || prev.status === "start" || s.status === "start") map.set(s.step, s);
      if (s.status === "ok" || s.status === "fail") map.set(s.step, s);
    }
    return map;
  }, [steps]);

  if (!open) return null;

  const failed = finished !== false && !finished.ok;

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-panel">
      <div className="w-full max-w-[min(92vw,560px)] px-4">
        <div className="flex items-center justify-center">
          {backOnline ? (
            <CheckCircle2 className="h-12 w-12 text-location" />
          ) : failed ? (
            <ServerCrash className="h-12 w-12 text-alert" />
          ) : restarting ? (
            <RefreshCw className="h-12 w-12 animate-spin text-ink" />
          ) : (
            <Download className="h-12 w-12 text-stamp" />
          )}
        </div>

        <h2 className="mt-5 text-center text-[20px] font-medium text-ink">
          {backOnline ? "更新完成，请刷新页面" : failed ? "更新失败" : restarting ? "服务重启中" : "正在更新 PersonaBot"}
        </h2>
        <p className="mt-1.5 text-center text-[13px] leading-relaxed text-muted">
          {backOnline
            ? "新版本已在运行：刷新网页即可继续使用（旧页面的接口可能已失效）。"
            : finished !== false && !finished.ok
              ? finished.message
              : restarting
                ? "代码已更新并构建完成，服务正在自动重启，请稍候…"
                : "更新期间请勿关闭页面或退出；页面会在服务重启后自动提示刷新。"}
        </p>

        {/* 进度条 */}
        <div className="mt-6">
          <div className="flex items-baseline justify-between font-mono text-[11px] text-muted">
            <span>{restarting && !backOnline ? "RESTARTING" : failed ? "FAILED" : "UPDATING"}</span>
            <span className="tabular-nums text-ink">{Math.min(100, Math.round(percent))}%</span>
          </div>
          <div className="mt-2 h-2 w-full overflow-hidden border border-rule bg-ink/[0.04]">
            <div
              className={cn(
                "h-full transition-[width] duration-500",
                failed ? "bg-alert" : backOnline ? "bg-location" : restarting ? "bg-ink/40" : "bg-stamp",
              )}
              style={{ width: `${Math.min(100, Math.max(2, Math.round(percent)))}%` }}
            />
          </div>
          <div className="mt-1.5 text-right font-mono text-[10.5px] text-muted">已用 {elapsed}s</div>
        </div>

        {/* 步骤列表 */}
        <div className="mt-4 divide-y divide-rule border border-rule">
          {STEP_ORDER.map((step) => {
            const s = byStep.get(step);
            const status = s?.status ?? "pending";
            return (
              <div key={step} className="flex items-start gap-3 px-3 py-2 text-[12.5px]">
                <span className="mt-0.5 shrink-0">
                  {status === "ok" ? (
                    <CheckCircle2 className="h-3.5 w-3.5 text-location" />
                  ) : status === "fail" ? (
                    <XCircle className="h-3.5 w-3.5 text-alert" />
                  ) : status === "start" ? (
                    <RefreshCw className="h-3.5 w-3.5 animate-spin text-ink" />
                  ) : (
                    <CircleDashed className="h-3.5 w-3.5 text-muted" />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <div className={cn("font-medium", status === "pending" ? "text-muted" : "text-ink")}>
                    {s?.name ?? STEP_LABEL[step] ?? step}
                  </div>
                  {s?.message && status !== "start" && (
                    <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-all font-mono text-[10.5px] leading-relaxed text-muted">
                      {s.message}
                    </pre>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* 只在成功（引导刷新）或失败时给出可操作按钮 */}
        {(backOnline || failed) && (
          <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:justify-center">
            <Button className="w-full sm:w-auto" onClick={onReload}>
              <RefreshCw className="h-3.5 w-3.5" /> 刷新网页
            </Button>
            <Button variant="outline" className="w-full sm:w-auto" onClick={onClose}>
              关闭
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
