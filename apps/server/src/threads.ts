/**
 * 已保存会话（本地线程）。
 *
 * 上游 App 的会话列表走的是 CopilotKit 的富线程接口，那套只有 CopilotKit Intelligence（云）
 * 才支持；本地运行时上改名/归档必然抛 "Thread mutations are not available"。这里我们自己
 * 存会话：列表、改名、归档、删除、以及每条会话自己的消息历史，全部落在自有 store 里。
 */
export type SavedThread = {
  id: string;
  name: string;
  archived: boolean;
  agentId: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  /**
   * 剧本模式：这条会话按分区标签（narrative/status/thoughts/actions）输出。
   *
   * 挂在会话上而不是全局环境变量上，是因为两种模式共用同一条运行时：
   * 全局开会把 agent 模式的工具调用也塞进分区契约里，模型会开始把
   * delegate_task 写进 <narrative>。undefined = 从未设过（按关闭处理）。
   */
  storyMode?: boolean;
  /**
   * 客户端上报的**渲染能力**：它能渲染哪些分区。
   *
   * 与 storyMode 分开：开关是「要不要剧本模式」，zones 是「能渲染哪些」。
   * 没上报过（undefined）时服务端按全量下发，与改造前一致。
   */
  zones?: string[];
};

/** 主会话（App 里始终可用、不可删除的那条）的固定 id。 */
export const mainThreadId = "local-main";
/** 未命名会话的显示名（App 端同名同义）。 */
export const untitledThread = "新会话";

/** 会话最近更新时间用于排序，避免列表因毫秒级抖动而乱序。 */
export function sortThreads(threads: SavedThread[]): SavedThread[] {
  return [...threads].sort(
    (left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) ||
      left.createdAt.localeCompare(right.createdAt),
  );
}

/** 从消息里取一个像样的会话名：第一条用户文本，压平空白、截断。 */
export function titleFromMessages(messages: unknown, limit = 40): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const candidate = message as { role?: unknown; content?: unknown };
    if (candidate.role !== "user") continue;
    const text = flattenText(candidate.content);
    if (!text) continue;
    return text.length > limit ? `${text.slice(0, limit).trimEnd()}…` : text;
  }
  return undefined;
}

/** 消息内容既可能是字符串，也可能是 AG-UI 的分段数组。 */
function flattenText(content: unknown): string {
  if (typeof content === "string") return content.replace(/\s+/g, " ").trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") parts.push(part);
    else if (part && typeof part === "object") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * 把一次请求带来的信息合进会话记录：改名/归档是显式操作，标题与消息数是自动维护的。
 * 自动改标题只在会话还没被用户命名时发生，绝不覆盖用户自己起的名字。
 */
export function mergeThread(
  existing: SavedThread | undefined,
  id: string,
  options: {
    now: string;
    agentId?: string;
    name?: string;
    archived?: boolean;
    autoTitle?: string;
    messageCount?: number;
    storyMode?: boolean;
    zones?: string[];
    touch?: boolean;
  },
): SavedThread {
  const previousName = existing?.name?.trim() ?? "";
  const explicitName = options.name?.trim();
  const autoTitle = options.autoTitle?.trim();
  const keepUserTitle = !!previousName && previousName !== untitledThread;
  const name =
    explicitName || (keepUserTitle ? previousName : autoTitle || previousName || untitledThread);
  return {
    id,
    name,
    archived: options.archived ?? existing?.archived ?? false,
    agentId: options.agentId ?? existing?.agentId ?? "default",
    createdAt: existing?.createdAt ?? options.now,
    updatedAt: options.touch === false ? (existing?.updatedAt ?? options.now) : options.now,
    messageCount: Math.max(options.messageCount ?? existing?.messageCount ?? 0, 0),
    // 显式传入才覆盖；不传就沿用现有值（与 archived 同语义）。
    storyMode: options.storyMode ?? existing?.storyMode,
    zones: options.zones ?? existing?.zones,
  };
}

/** 会话存储用的 key：主会话沿用历史记录 id，保证升级后老历史还在。 */
export function conversationRecordId(threadId: string | undefined): string {
  if (!threadId || threadId === mainThreadId) return "default";
  return threadId;
}

/**
 * 会话级剧本模式：会话上显式设过就用它，没设过回落全局 `STORY_MODE`。
 *
 * 两个引擎（自带 `conversation.ts` 与 `mastra-engine.ts`）共用这一处判定，
 * 否则「一个引擎认开关、另一个不认」这种漂移只有在跑真局时才暴露。
 */
export async function resolveStoryMode(
  db: { get<T>(owner: string, kind: string, id: string): Promise<T | null> | T | null },
  owner: string,
  threadId: string | undefined,
  fallback: boolean | undefined,
): Promise<boolean> {
  const base = fallback ?? false;
  if (!threadId) return base;
  try {
    const thread = await db.get<{ storyMode?: boolean }>(owner, "threads", threadId);
    return thread?.storyMode ?? base;
  } catch {
    return base;
  }
}

/**
 * 一次读齐会话的剧本配置：开关 + 客户端能渲染哪些分区。
 *
 * 分开读会多打一次库、也可能读到两次写之间的中间态；两个值必须来自同一条记录，
 * 否则会出现「开关是新值、能力是旧值」的错配。
 *
 * `zones` 为 undefined 表示客户端没上报过能力 —— 调用方应下发全量（与改造前一致）。
 */
export async function resolveStoryConfig(
  db: { get<T>(owner: string, kind: string, id: string): Promise<T | null> | T | null },
  owner: string,
  threadId: string | undefined,
  fallbackStoryMode: boolean | undefined,
): Promise<{ storyMode: boolean; zones: string[] | undefined }> {
  const base = fallbackStoryMode ?? false;
  if (!threadId) return { storyMode: base, zones: undefined };
  try {
    const thread = await db.get<{ storyMode?: boolean; zones?: string[] }>(
      owner,
      "threads",
      threadId,
    );
    return { storyMode: thread?.storyMode ?? base, zones: thread?.zones };
  } catch {
    return { storyMode: base, zones: undefined };
  }
}

/**
 * 从运行时请求里取 threadId。
 *
 * 官方多路由模式把线程号放在 body（`{threadId, runId, messages}`），
 * 少数客户端放在 query（`?threadId=`）或路径里。三处都试 —— 取不到就返回 undefined，
 * 调用方据此退回全局开关，而不是猜一个线程号。
 *
 * body 只能读一次且后面运行时还要用，所以必须 clone。解析失败（不是 JSON）不算错误。
 */
export async function threadIdFromRequest(request: Request): Promise<string | undefined> {
  try {
    const fromQuery = new URL(request.url).searchParams.get("threadId");
    if (fromQuery) return fromQuery;
  } catch {
    // URL 解析失败就往下走
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    try {
      const body: unknown = await request.clone().json();
      const id = (body as { threadId?: unknown } | null)?.threadId;
      if (typeof id === "string" && id.trim()) return id.trim();
    } catch {
      // 不是 JSON（或已被消费）——不是错误，交给后面兜底
    }
  }
  try {
    const match = /\/threads?\/([^/?#]+)/.exec(request.url);
    if (match?.[1]) return decodeURIComponent(match[1]);
  } catch {
    // 忽略
  }
  return undefined;
}
