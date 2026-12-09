/**
 * 会话历史预算。
 *
 * 背景（实测）：`conversations/default` 长到 416 条 / 650 万字之后，
 * 每轮都把整段历史塞给上游 → 网关回 200 但一个 token 都不吐
 * （AG-UI 侧只剩 RUN_STARTED/RUN_FINISHED），要等 60 秒续跑才出答案。
 * 模型并不需要整本历史；需要的是「最近在聊什么」。
 *
 * 规则：
 * 1. 最后一条 user 及其之后的消息无条件保留（那是这一轮的问题）；
 * 2. 从这条往前累加，超过预算就停；
 * 3. 单条过长只留头尾（工具输出经常一次几十万字）；
 * 4. 裁完若以 assistant 开头就去掉——上游对「首条不是 user」的容忍度不一致。
 */

export const HISTORY_BUDGET_CHARS = 60_000;
export const MESSAGE_CLIP_CHARS = 8_000;

type ChatMessage = { role?: string; content?: unknown };

const textOf = (message: ChatMessage) =>
  typeof message.content === "string" ? message.content : "";

const clip = (text: string, limit = MESSAGE_CLIP_CHARS) => {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.7);
  const tail = limit - head;
  return `${text.slice(0, head)}\n\n…（省略 ${text.length - limit} 字）…\n\n${text.slice(-tail)}`;
};

export function trimHistory<T extends ChatMessage>(
  messages: readonly T[],
  budget = HISTORY_BUDGET_CHARS,
): T[] {
  if (messages.length === 0) return [];
  const prepare = (message: T) => ({ ...message, content: clip(textOf(message)) }) as T;

  // 这一轮的问题（最后一条 user）之后的内容全部保留
  let lastUser = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      lastUser = index;
      break;
    }
  }
  const tailStart = lastUser >= 0 ? lastUser : messages.length - 1;
  const kept: T[] = messages.slice(tailStart).map(prepare);
  let used = kept.reduce((sum, message) => sum + String(message.content).length, 0);

  for (let index = tailStart - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    const prepared = prepare(message);
    const size = String(prepared.content).length;
    if (used + size > budget) break;
    kept.unshift(prepared);
    used += size;
  }

  while (kept.length > 1 && kept[0]?.role !== "user") kept.shift();
  return kept;
}
