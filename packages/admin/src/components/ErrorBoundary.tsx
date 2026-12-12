import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@/components/ui/primitives";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * 渲染错误兜底：任一页面渲染抛错时给出可恢复的错误页，而不是整屏白屏。
 * 复位有两条路：App.tsx 内层以「location.pathname + location.search」作 key（切页面或改筛选
 * 即重挂子树复位），或在错误页点「重试」清掉 error 状态；外层另兜 Layout 自身。
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // 不要吞掉：控制台留痕便于排查（不包含用户数据）。
    console.error("[personabot] 页面渲染失败", error, info.componentStack);
  }

  private retry = (): void => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="mx-auto max-w-xl border border-rule bg-panel p-6">
        <h2 className="font-display text-[16px] font-medium uppercase tracking-[0.06em] text-ink">页面出错了</h2>
        <p className="mt-2 text-[13px] leading-relaxed text-muted">
          这个页面在渲染时抛出了异常。切换页面或筛选后会自动恢复，也可以点「重试」；若持续失败，请刷新页面或检查该页数据。
        </p>
        <pre className="mt-3 max-h-40 overflow-auto border border-rule bg-ink/[0.03] p-3 font-mono text-[11px] text-muted">
          {error.message}
        </pre>
        <div className="mt-4 flex gap-2">
          <Button size="sm" onClick={this.retry}>
            重试
          </Button>
          <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
            刷新页面
          </Button>
        </div>
      </div>
    );
  }
}
