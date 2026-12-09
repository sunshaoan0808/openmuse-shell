import {
  createContext,
  type ReactNode,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppState, Platform } from "react-native";
import type {
  AgentTask,
  AgentWorkspace,
  CreateTaskInput,
} from "../../../packages/domain/src/agent";
import { nextPollDelay } from "./poll-cadence";
import { useWorkspace } from "./workspace";

interface AgentContextValue {
  data?: AgentWorkspace;
  error: string;
  refresh: () => Promise<void>;
  mutate: <T>(path: string, body: unknown, idempotencyKey?: string) => Promise<T>;
  delegate: (input: CreateTaskInput) => Promise<AgentTask>;
}

/**
 * 相位（聊天层推导的「正在思考 / 正在出字 / 正在用工具」）单独一条 context。
 *
 * 它每出一段字就可能更新，和数据快照不是同一种节奏；混在同一个 value 里会让
 * 每次相位变化都把任务列表、通知列表这些纯数据消费者一起重渲染。
 */
export interface AgentPhase {
  /**
   * 聊天这一层最近一次"出问题了"（连不上/这一轮失败），顶栏状态行要优先说这个。
   * 原因：顶栏读的是服务端的实时活动，客户端把流断了它并不知道，于是界面上
   * 弹着红色报错、顶栏却还在说"正在搜索网页…"（真机上就是这么被发现的）。
   */
  chatTrouble: string;
  setChatTrouble: (text: string) => void;
  /**
   * 聊天层推导出的当前相位文案（空串 = 没在跑）。顶栏优先显示它：
   * THINKING/TYPING 这两段只有客户端知道（服务端只在工具调用时才有话可说），
   * 聊天页算好推上来，顶栏/头像面板直接用——三处共用同一份推导（labels.agentPhase）。
   */
  runPhase: string;
  setRunPhase: (text: string) => void;
}
const AgentContext = createContext<AgentContextValue | null>(null);
/** 相位单独一条线：聊天每出一个字都会更新它，不该把所有数据消费者一起拖下水。 */
const AgentPhaseContext = createContext<AgentPhase | null>(null);
export function AgentWorkspaceProvider({ children }: { children: ReactNode }) {
  const { api } = useWorkspace();
  const [data, setData] = useState<AgentWorkspace>();
  const [chatTrouble, setChatTrouble] = useState("");
  const [runPhase, setRunPhase] = useState("");
  const [error, setError] = useState("");
  const requestVersion = useRef(0);
  // 上次快照的 ETag：服务端没变就回 304，连解析和重渲染都省掉
  const etag = useRef("");
  const refresh = useCallback(async () => {
    const version = ++requestVersion.current;
    try {
      // 轮询拿精简快照：产物正文不在每次轮询里搬（默认快照 5.9MB，slim 后 ~0.9MB）。
      // 正文在打开产物时按 id 单独取。
      const next = await api.request<AgentWorkspace>("/api/agent?slim=1", undefined, undefined, {
        headers: etag.current ? { "If-None-Match": etag.current } : undefined,
        onHeaders: (headers) => {
          const value = headers.get("etag");
          if (value) etag.current = value;
        },
      });
      if (!next) return; // 304：没变化，不 setData、不重渲染
      if (version === requestVersion.current) {
        // 后台刷新标成「非紧急」：用户点通知/任务时 React 先处理点击，
        // 不会让一份轮询结果把这下按住（这是「点一下等一秒」的另一半原因）。
        startTransition(() => {
          setData(next);
          setError("");
        });
      }
    } catch (e) {
      if (version === requestVersion.current) setError(e instanceof Error ? e.message : String(e));
      throw e;
    }
  }, [api]);
  // 轮询按"有没有活干"自适应：在跑就 3 秒，闲着就 12 秒（跨境外链路下这一项最省时间）
  const latest = useRef<AgentWorkspace | undefined>(undefined);
  latest.current = data ?? latest.current;
  useEffect(() => {
    const visible = () =>
      AppState.currentState !== "background" &&
      AppState.currentState !== "inactive" &&
      (Platform.OS !== "web" || typeof document === "undefined" || !document.hidden);
    let polling = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const schedule = () => {
      if (stopped) return;
      clearTimeout(timer);
      timer = setTimeout(poll, nextPollDelay(latest.current));
    };
    const poll = () => {
      if (stopped) return;
      if (!visible() || polling) return schedule();
      polling = true;
      void refresh()
        .catch(() => {})
        .finally(() => {
          polling = false;
          schedule();
        });
    };
    poll();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") poll();
    });
    if (Platform.OS === "web" && typeof document !== "undefined")
      document.addEventListener("visibilitychange", poll);
    return () => {
      stopped = true;
      clearTimeout(timer);
      subscription.remove();
      requestVersion.current++;
      if (Platform.OS === "web" && typeof document !== "undefined")
        document.removeEventListener("visibilitychange", poll);
    };
  }, [refresh]);
  const mutate = useCallback(
    async <T,>(path: string, body: unknown, idempotencyKey?: string): Promise<T> => {
      const result = await api.request<T>(`/api/agent${path}`, body, undefined, { idempotencyKey });
      // The successful mutation stays successful even if the following read fails.
      await refresh().catch(() => {});
      return result;
    },
    [api, refresh],
  );
  const delegate = useCallback(
    // 幂等键：链路抖动重发时服务端只认一个任务（不会变成两个）
    (input: CreateTaskInput) =>
      mutate<AgentTask>(
        "/tasks",
        input,
        `task-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      ),
    [mutate],
  );
  // 记忆化：父组件重渲染但依赖没变时，消费者不再跟着重渲染
  const value = useMemo(
    () => ({ data, error, refresh, mutate, delegate }),
    [data, error, refresh, mutate, delegate],
  );
  const phase = useMemo(
    () => ({ chatTrouble, setChatTrouble, runPhase, setRunPhase }),
    [chatTrouble, runPhase],
  );
  return (
    <AgentPhaseContext.Provider value={phase}>
      <AgentContext.Provider value={value}>{children}</AgentContext.Provider>
    </AgentPhaseContext.Provider>
  );
}
export function useAgentPhase(): AgentPhase {
  const phase = useContext(AgentPhaseContext);
  if (!phase) throw new Error("智能体工作区不可用");
  return phase;
}
export function useAgentWorkspace() {
  const context = useContext(AgentContext);
  if (!context) throw new Error("智能体工作区不可用");
  return context;
}
