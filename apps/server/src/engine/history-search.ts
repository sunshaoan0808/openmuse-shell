/**
 * 历史检索 —— 「别凭印象答，先去翻原话」。
 *
 * Muse 那边的提示词有一条硬规则：遇到关于过去工作、日期、人物、偏好的问题，
 * 先搜长期记忆或原始对话，不要相信自己「好像记得」。记忆文件本身是压缩过的
 * （见 memory-sediment.ts），压缩一定丢细节；原始消息还在库里，所以必须有
 * 一条能回到原话的路。
 *
 * 这里只做纯函数部分（可单测），落库读取在 chat-tools.ts 的 search_history 里。
 */

export interface HistoryMessage {
  id?: string;
  role?: string;
  content?: unknown;
  createdAt?: string;
}

export interface HistoryRecord {
  id: string;
  messages?: HistoryMessage[];
}

export interface HistoryHit {
  threadId: string;
  messageId: string | null;
  role: string;
  at: string;
  snippet: string;
  score: number;
}

/** 消息正文可能是字符串，也可能是 parts 数组；统一摊平成文本。 */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part)
          return String((part as { text?: unknown }).text ?? "");
        return "";
      })
      .join(" ");
  if (content && typeof content === "object" && "text" in content)
    return String((content as { text?: unknown }).text ?? "");
  return "";
}

/** 查询按空白切开，全部词都出现才算命中（中文没空格时就是一个整词）。 */
export function queryTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
}

function snippetAround(text: string, term: string): string {
  const at = text.toLowerCase().indexOf(term);
  if (at < 0) return text.slice(0, 160);
  const start = Math.max(0, at - 60);
  const end = Math.min(text.length, at + term.length + 100);
  const body = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

/**
 * 在若干线程的消息里找命中。只有**包含全部查询词**的消息才算命中，
 * 命中的词越多分越高；同分按时间新的在前。
 */
export function searchHistory(
  records: readonly HistoryRecord[],
  query: string,
  limit = 8,
): HistoryHit[] {
  const terms = queryTerms(query);
  if (!terms.length) return [];
  const hits: HistoryHit[] = [];
  for (const record of records) {
    for (const message of record.messages ?? []) {
      const text = messageText(message.content);
      if (!text) continue;
      const lower = text.toLowerCase();
      if (!terms.every((term) => lower.includes(term))) continue;
      hits.push({
        threadId: record.id,
        messageId: message.id ?? null,
        role: message.role ?? "unknown",
        at: message.createdAt ?? "",
        snippet: snippetAround(text, terms[0]!),
        score: terms.length,
      });
    }
  }
  hits.sort((a, b) => b.score - a.score || (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return hits.slice(0, limit);
}
