/**
 * 对话窗口压缩（真正对齐 Muse 的那一半）。
 *
 * 之前的做法是「截断」：超出 6 万字的老消息直接不发给模型 —— 省了 token，但老信息也就丢了。
 * Muse 的分层不是这样：会话原文只留最近窗口，窗口外的内容先被提炼成**记忆条目**
 * （带出处与 threadId），再离开上下文。这样「不发给模型」不等于「不知道」。
 *
 * 触发：service.maintain() 每分钟扫一次会话；超出预算且有新内容时才跑。
 * 幂等：水位线记在 `compaction-state`（id = threadId，upToId = 已压缩到的消息 id），
 * 重复调用只会处理水位线之后的新段。
 * 静默：任何失败都只是「这次没压」，绝不影响对话。
 */
import { HISTORY_BUDGET_CHARS, trimHistory } from "./history.ts";
import { type MemoryStore, rememberMemory } from "./memory-dedupe.ts";
import { completeOnce, memoryId } from "./memory-sediment.ts";

type Message = { id?: string; role?: string; content?: unknown; at?: string };

export interface CompactionResult {
  threadId: string;
  /** 本次被压缩（从上下文里移出）的消息条数 */
  compacted: number;
  /** 本次新写入 / 归并的记忆条数 */
  facts: number;
  skipped?: string;
}

/** 段太小不值得调模型。 */
const MIN_SEGMENT_CHARS = 2_000;
/** 单次送给模型的字符上限（一段 = 一次提炼）。 */
const CHUNK_CHARS = 10_000;
/** 每条消息进摘要时的上限：历史里有整段几十万字的工具输出，原样发会撑爆。 */
const DIGEST_MESSAGE_CHARS = 1_200;
/** 一次运行最多处理的摘要字符：maintain 每分钟一次，分几次把长历史吃完。 */
const MAX_RUN_CHARS = 60_000;
const MAX_FACTS_PER_CHUNK = 8;

const textOf = (message: Message) =>
  typeof message.content === "string" ? message.content.trim() : "";

/** 摘要用的短版本：超长只留头尾，避免一条就吃掉整个预算。 */
const digestOf = (message: Message) => {
  const text = textOf(message);
  if (text.length <= DIGEST_MESSAGE_CHARS) return text;
  const head = Math.floor(DIGEST_MESSAGE_CHARS * 0.7);
  const tail = DIGEST_MESSAGE_CHARS - head;
  return `${text.slice(0, head)}\n…（省略 ${text.length - DIGEST_MESSAGE_CHARS} 字）…\n${text.slice(-tail)}`;
};

const parseFacts = (text: string): string[] => {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length >= 4 && item.length <= 200)
      .slice(0, MAX_FACTS_PER_CHUNK);
  } catch {
    return [];
  }
};

const buildPrompt = (chunk: Message[]) => {
  const lines = chunk
    .map((message) => {
      const who = message.role === "assistant" ? "助手" : "用户";
      return `${who}：${digestOf(message)}`;
    })
    .join("\n");
  return [
    "下面是一段较早的对话记录。请提炼**值得长期记住**的内容，输出 JSON 字符串数组。",
    "",
    "值得记：用户的偏好与习惯、明确做出的决定、稳定的环境/设备/项目事实、用户定下的规则。",
    "不要记：寒暄、一次性的数字、临时的中间结论、助手的客套话、任何密码/token/密钥。",
    "每条一句话，不超过 60 字，最多 8 条；没有值得记的就输出 []。",
    "只输出 JSON 数组，不要解释、不要代码块。",
    "",
    lines,
  ].join("\n");
};

export async function compactConversation(
  store: MemoryStore,
  owner: string,
  threadId: string,
  messages: readonly Message[],
  options: { budget?: number } = {},
): Promise<CompactionResult> {
  const budget = options.budget ?? HISTORY_BUDGET_CHARS;
  const result: CompactionResult = { threadId, compacted: 0, facts: 0 };
  if (messages.length === 0) return { ...result, skipped: "没有消息" };

  // 窗口内保留的那批消息；它们之前的都算「要被压缩掉的」
  const window = trimHistory(messages as never, budget) as unknown as Message[];
  const firstKeptId = window[0]?.id;
  const cutIndex = firstKeptId ? messages.findIndex((message) => message.id === firstKeptId) : 0;
  if (cutIndex <= 0) return { ...result, skipped: "还没超出预算" };

  const states = await store.list<{ id: string; upToId?: string }>(owner, "compaction-state");
  const upToId = states.find((state) => state.id === threadId)?.upToId;
  const from = upToId ? messages.findIndex((message) => message.id === upToId) + 1 : 0;
  if (from >= cutIndex) return { ...result, skipped: "没有新内容" };

  const segment = messages.slice(from, cutIndex).filter((message) => textOf(message));
  const chars = segment.reduce((sum, message) => sum + textOf(message).length, 0);
  if (chars < MIN_SEGMENT_CHARS) return { ...result, skipped: "这一段太短" };

  // 一次运行只吃一个预算窗口（watermark 会推进，下次继续）。
  // 长会话动辄几百万字，一口气吃完会让 maintain 卡住好几分钟。
  const take: Message[] = [];
  let digestBudget = 0;
  for (const message of segment) {
    const size = digestOf(message).length;
    if (digestBudget + size > MAX_RUN_CHARS && take.length) break;
    take.push(message);
    digestBudget += size;
  }

  // 按字符切块，逐块提炼
  const chunks: Message[][] = [];
  let current: Message[] = [];
  let used = 0;
  for (const message of take) {
    const size = digestOf(message).length;
    if (used + size > CHUNK_CHARS && current.length) {
      chunks.push(current);
      current = [];
      used = 0;
    }
    current.push(message);
    used += size;
  }
  if (current.length) chunks.push(current);

  let facts = 0;
  for (const chunk of chunks) {
    const { text, error } = await completeOnce(buildPrompt(chunk));
    if (error || !text) {
      console.warn(`[compaction] 提炼失败（${chunk.length} 条）：${error ?? "空输出"}`);
      continue;
    }
    for (const fact of parseFacts(text)) {
      await rememberMemory(store, owner, {
        id: memoryId(fact),
        text: fact,
        source: "对话压缩",
        kind: "fact",
        temp: 2,
        threadId,
        sourceMessageIds: chunk
          .map((message) => message.id)
          .filter((id): id is string => typeof id === "string"),
        createdAt: new Date().toISOString(),
      });
      facts += 1;
    }
  }

  const lastId = take.at(-1)?.id;
  if (lastId) {
    await store.put(owner, "compaction-state", {
      id: threadId,
      upToId: lastId,
      at: new Date().toISOString(),
      compacted: take.length,
    });
  }
  return { threadId, compacted: take.length, facts };
}
