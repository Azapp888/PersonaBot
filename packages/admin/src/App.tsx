import { lazy, Suspense } from "react";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { AuthProvider, useAuth } from "@/lib/auth";
import { SetupProvider, useSetup } from "@/lib/setup";
import { ToastProvider } from "@/components/ui/toast";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { Layout } from "@/components/Layout";
import { LoginPage } from "@/pages/Login";

// 路由级代码分割：各管理页按需加载，降低首屏体积
const DashboardPage = lazy(() => import("@/pages/Dashboard").then((m) => ({ default: m.DashboardPage })));
const BotsPage = lazy(() => import("@/pages/Bots").then((m) => ({ default: m.BotsPage })));
const PersonasPage = lazy(() => import("@/pages/Personas").then((m) => ({ default: m.PersonasPage })));
const ModelsPage = lazy(() => import("@/pages/Models").then((m) => ({ default: m.ModelsPage })));
const MemoriesPage = lazy(() => import("@/pages/Memories").then((m) => ({ default: m.MemoriesPage })));
const ConversationsPage = lazy(() =>
  import("@/pages/Conversations").then((m) => ({ default: m.ConversationsPage })),
);
const StatsPage = lazy(() => import("@/pages/Stats").then((m) => ({ default: m.StatsPage })));
const LogsPage = lazy(() => import("@/pages/Logs").then((m) => ({ default: m.LogsPage })));
const OpenApiPage = lazy(() => import("@/pages/OpenApi").then((m) => ({ default: m.OpenApiPage })));
const SkillsPage = lazy(() => import("@/pages/Skills").then((m) => ({ default: m.SkillsPage })));
const SettingsPage = lazy(() => import("@/pages/Settings").then((m) => ({ default: m.SettingsPage })));
// 首次安装后的初始化引导
const SetupPage = lazy(() => import("@/pages/Setup").then((m) => ({ default: m.SetupPage })));

function PageFallback() {
  return <div className="flex min-h-[40vh] items-center justify-center text-sm text-muted-foreground">加载中...</div>;
}

function ScreenLoading() {
  return <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">加载中...</div>;
}

/** 初始化状态读取失败时的兜底页：给出原因与重试，而不是直接放行。 */
function SetupUnavailable({ message }: { message: string }) {
  return (
    <div className="mx-auto mt-16 max-w-lg border border-rule bg-panel p-6">
      <h2 className="font-display text-[16px] font-medium uppercase tracking-[0.06em] text-ink">无法读取初始化状态</h2>
      <p className="mt-2 text-[13px] leading-relaxed text-muted">{message}</p>
      <p className="mt-2 text-[12.5px] leading-relaxed text-muted">
        为避免在未完成初始化的实例上进入后台，这里不会自动放行。请确认服务端可访问后刷新页面。
      </p>
      <button
        className="mt-4 border border-rule px-3 py-1.5 font-mono text-[12px] uppercase tracking-[0.06em] text-ink hover:bg-ink/[0.05]"
        onClick={() => window.location.reload()}
      >
        刷新页面
      </button>
    </div>
  );
}

/**
 * 后台主体：未完成初始化引导时统一重定向到 /setup。
 * 状态读取失败（没有 status 但有 error）时显示错误页：放行会让未初始化的实例裸奔。
 */
function Protected() {
  const { username, ready } = useAuth();
  const { status, loading, error } = useSetup();
  const location = useLocation();
  if (!ready) return <ScreenLoading />;
  if (!username) return <Navigate to="/login" replace />;
  if (loading) return <ScreenLoading />;
  if (!status && error) return <SetupUnavailable message={error} />;
  if (status && !status.initialized) return <Navigate to="/setup" replace />;
  return (
    // 外层兜住 Layout 自身；内层按「路径 + 查询串」作 key，切页面或改筛选都会重挂复位
    <ErrorBoundary>
      <Layout>
        <ErrorBoundary key={`${location.pathname}${location.search}`}>
          <Suspense fallback={<PageFallback />}>
            <Outlet />
          </Suspense>
        </ErrorBoundary>
      </Layout>
    </ErrorBoundary>
  );
}

/** 引导页自带完整布局（不套侧边栏）；已完成则回后台，未登录则先登录。 */
function SetupRoute() {
  const { username, ready } = useAuth();
  const { status, loading, error } = useSetup();
  if (!ready) return <ScreenLoading />;
  if (!username) return <Navigate to="/login" replace />;
  if (loading) return <ScreenLoading />;
  if (!status && error) return <SetupUnavailable message={error} />;
  if (status?.initialized) return <Navigate to="/" replace />;
  return (
    <ErrorBoundary>
      <Suspense fallback={<ScreenLoading />}>
        <SetupPage />
      </Suspense>
    </ErrorBoundary>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <AuthProvider>
        <SetupProvider>
          <BrowserRouter>
            <Routes>
              <Route path="/login" element={<LoginPage />} />
              <Route path="/setup" element={<SetupRoute />} />
              <Route element={<Protected />}>
                <Route path="/" element={<DashboardPage />} />
                <Route path="/bots" element={<BotsPage />} />
                <Route path="/personas" element={<PersonasPage />} />
                <Route path="/models" element={<ModelsPage />} />
                <Route path="/memories" element={<MemoriesPage />} />
                <Route path="/conversations" element={<ConversationsPage />} />
                <Route path="/stats" element={<StatsPage />} />
                <Route path="/logs" element={<LogsPage />} />
                <Route path="/open-api" element={<OpenApiPage />} />
                <Route path="/skills" element={<SkillsPage />} />
                <Route path="/settings" element={<SettingsPage />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Route>
            </Routes>
          </BrowserRouter>
        </SetupProvider>
      </AuthProvider>
    </ToastProvider>
  );
}
