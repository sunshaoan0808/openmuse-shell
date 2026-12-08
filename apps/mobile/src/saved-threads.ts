import { useCallback, useEffect, useState } from "react";
import {
  OPTIONAL_STORY_ZONE_NAMES,
  STORY_ZONE_NAMES,
} from "../../../packages/domain/src/story-zones";
import { useWorkspace } from "./workspace";

/**
 * 已保存会话（我们自己的实现）。
 *
 * 上游用 CopilotKit 的 useThreads：列表/改名/归档都打云上的富线程接口，本地运行时上必然
 * 报 "Thread mutations are not available"。这里换成打我们自己的 /api/threads，
 * 返回结构刻意与 useThreads 对齐（threads / isLoading / error / renameThread …），
 * 界面代码只要换 hook 名。
 */
export type SavedThread = {
  id: string;
  name: string;
  archived: boolean;
  agentId: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  /** 剧本模式：该会话按分区标签输出。未设过 = 关。 */
  storyMode?: boolean;
  /** 本客户端能渲染的分区（能力上报）。未设过 = 服务端按全量下发。 */
  zones?: string[];
};

export function useSavedThreads({ enabled }: { enabled: boolean }) {
  const { api } = useWorkspace();
  const [threads, setThreads] = useState<SavedThread[]>([]);
  const [isLoading, setLoading] = useState(enabled);
  const [error, setError] = useState<Error | null>(null);
  const [isMutating, setMutating] = useState(false);

  const load = useCallback(async () => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const result = await api.request<{ threads: SavedThread[] }>("/api/threads");
      setThreads(result.threads ?? []);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setLoading(false);
    }
  }, [api, enabled]);

  useEffect(() => {
    void load();
  }, [load]);

  const mutate = useCallback(
    async (path: string, body: unknown, method: string) => {
      setMutating(true);
      try {
        await api.request(path, body, method);
        await load();
      } finally {
        setMutating(false);
      }
    },
    [api, load],
  );

  return {
    threads,
    isLoading,
    error,
    isMutating,
    refetchThreads: () => void load(),
    renameThread: (id: string, name: string) =>
      mutate(`/api/threads/${encodeURIComponent(id)}`, { name }, "PATCH"),
    /**
     * 剧本模式开关：按会话生效，不影响 agent 模式。
     *
     * 同时上报本客户端能渲染的分区（能力协商）：服务端只下发交集，
     * 以后加新分区时旧客户端不会收到它渲染不了的内容。
     */
    setStoryMode: (id: string, storyMode: boolean) =>
      mutate(
        `/api/threads/${encodeURIComponent(id)}`,
        {
          storyMode,
          // 能力 ≠ 启用：这里报的是「本客户端渲染得了什么」。服务端还有自己的
          // 白名单（STORY_OPTIONAL_ZONES），两边都满足才会真的下发。
          zones: [...STORY_ZONE_NAMES, ...OPTIONAL_STORY_ZONE_NAMES],
        },
        "PATCH",
      ),
    archiveThread: (id: string) =>
      mutate(`/api/threads/${encodeURIComponent(id)}/archive`, {}, "POST"),
    unarchiveThread: (id: string) =>
      mutate(`/api/threads/${encodeURIComponent(id)}/unarchive`, {}, "POST"),
    deleteThread: (id: string) =>
      mutate(`/api/threads/${encodeURIComponent(id)}`, undefined, "DELETE"),
    // 服务端一次返回全部会话，没有分页
    hasMoreThreads: false,
    isFetchingMoreThreads: false,
    fetchMoreError: null as Error | null,
    fetchMoreThreads: () => {},
  };
}
