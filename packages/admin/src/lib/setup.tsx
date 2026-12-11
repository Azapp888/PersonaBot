import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type { SetupStatus } from "@/lib/types";

/**
 * 初始化引导的全局状态。
 *
 * 引导状态需要被两处共享：
 * - 路由守卫（未完成引导时把任何后台页面重定向到 /setup）；
 * - 引导页本身（每完成一步后刷新计数，最后一步标记完成）。
 *
 * 因此统一放在 Provider 里缓存，避免守卫与页面各请求一次。
 */
interface SetupContextValue {
  status: SetupStatus | null;
  loading: boolean;
  /** 最近一次拉取失败的原因；null 表示没有错误。 */
  error: string | null;
  refresh: () => Promise<SetupStatus | null>;
  /** 进入引导时固化 pending 状态（幂等），避免配好第一个模型就被判定为已完成。 */
  begin: () => Promise<SetupStatus | null>;
  /** 标记引导完成；状态更新后守卫会把用户送回后台。 */
  complete: () => Promise<SetupStatus>;
  /** 重新打开引导（设置页入口）。 */
  restart: () => Promise<SetupStatus>;
  /** 引导页内部步骤完成后就地更新计数，省一次往返。 */
  patch: (next: SetupStatus) => void;
}

const SetupContext = createContext<SetupContextValue>({
  status: null,
  loading: true,
  error: null,
  refresh: async () => null,
  begin: async () => null,
  complete: async () => {
    throw new Error("SetupProvider 未挂载");
  },
  restart: async () => {
    throw new Error("SetupProvider 未挂载");
  },
  patch: () => undefined,
});

export function useSetup(): SetupContextValue {
  return useContext(SetupContext);
}

export function SetupProvider({ children }: { children: ReactNode }) {
  const { username, ready } = useAuth();
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await api.setupStatus();
      setStatus(next);
      setError(null);
      return next;
    } catch (err) {
      // 保留上一次的 status：失败不应该被解释成"没有初始化"，
      // 更不能让路由守卫因为 status 变 null 就放行未初始化的实例。
      setError((err as Error).message || "无法读取初始化状态");
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!ready) return;
    if (!username) {
      // 未登录时不做请求：登录页用公开的 probe 判断是否为首次使用
      setStatus(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    void refresh();
  }, [ready, username, refresh]);

  const begin = useCallback(async () => {
    try {
      const next = await api.beginSetup();
      setStatus(next);
      setError(null);
      return next;
    } catch (err) {
      setError((err as Error).message || "无法进入初始化引导");
      return null;
    }
  }, []);

  const complete = useCallback(async () => {
    const next = await api.completeSetup();
    setStatus(next);
    return next;
  }, []);

  const restart = useCallback(async () => {
    const next = await api.restartSetup();
    setStatus(next);
    return next;
  }, []);

  const patch = useCallback((next: SetupStatus) => setStatus(next), []);

  return (
    <SetupContext.Provider value={{ status, loading, error, refresh, begin, complete, restart, patch }}>
      {children}
    </SetupContext.Provider>
  );
}
