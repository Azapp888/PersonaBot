import { lazy, Suspense } from "react";
import { BrowserRouter, Navigate, Outlet, Route, Routes } from "react-router-dom";
import { AuthProvider, useAuth } from "@/lib/auth";
import { SetupProvider, useSetup } from "@/lib/setup";
import { ToastProvider } from "@/components/ui/toast";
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

/**
 * 后台主体：未完成初始化引导时统一重定向到 /setup，
 * 避免用户面对一堆空页面自己摸索（状态拉取失败时放行，不让人卡死）。
 */
function Protected() {
  const { username, ready } = useAuth();
  const { status, loading } = useSetup();
  if (!ready) return <ScreenLoading />;
  if (!username) return <Navigate to="/login" replace />;
  if (loading) return <ScreenLoading />;
  if (status && !status.initialized) return <Navigate to="/setup" replace />;
  return (
    <Layout>
      <Suspense fallback={<PageFallback />}>
        <Outlet />
      </Suspense>
    </Layout>
  );
}

/** 引导页自带完整布局（不套侧边栏）；已完成则回后台，未登录则先登录。 */
function SetupRoute() {
  const { username, ready } = useAuth();
  const { status, loading } = useSetup();
  if (!ready) return <ScreenLoading />;
  if (!username) return <Navigate to="/login" replace />;
  if (loading) return <ScreenLoading />;
  if (status?.initialized) return <Navigate to="/" replace />;
  return (
    <Suspense fallback={<ScreenLoading />}>
      <SetupPage />
    </Suspense>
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
