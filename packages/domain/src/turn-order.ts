/**
 * 把「晚到的回答」摆回它所属的问题下面。
 *
 * 现场：问「西安的天气怎么样？」之后，那一轮在后台跑了很久，用户又发了「下午好」、
 * 「检查环境」等几条。答案落库时只能追加到会话末尾，于是问题在 seq 232、答案在 250，
 * 中间隔着十几条别的对话 —— 用户往上翻是问题、往下看是别的，看起来像「问了没答」。
 *
 * 服务端给「这一轮跑出来的消息」打了 `turnOf`（触发它的用户消息 id）。
 * 这里只调整**展示顺序**：问题原位置不动，它这一轮的消息紧跟其后；没有归属的消息
 * 保持原相对顺序。完全不碰 seq 与游标语义。
 */
export type TurnMessage = {
  id?: string;
  role?: string;
  seq?: number;
  turnOf?: string;
  [key: string]: unknown;
};

export function orderByTurn<T extends TurnMessage>(messages: readonly T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const message of messages) {
    const owner = typeof message.turnOf === "string" ? message.turnOf : undefined;
    if (!owner) continue;
    const list = groups.get(owner) ?? [];
    list.push(message);
    groups.set(owner, list);
  }
  if (!groups.size) return [...messages];

  const present = new Set(
    messages.map((message) => (typeof message.id === "string" ? message.id : "")).filter(Boolean),
  );
  const placed = new Set<string>();
  const out: T[] = [];

  for (const message of messages) {
    const id = typeof message.id === "string" ? message.id : undefined;
    const owner = typeof message.turnOf === "string" ? message.turnOf : undefined;

    // 它自己属于某条问题，且那条问题就在本页 → 已经（或即将）被放到问题后面，跳过
    if (owner && present.has(owner)) continue;

    // 这是一条问题，且这一轮有消息挂上来 → 问题 + 它的整轮，按原相对顺序
    if (id && groups.has(id)) {
      if (placed.has(id)) continue;
      placed.add(id);
      out.push(message);
      for (const follow of groups.get(id) ?? []) {
        const followId = typeof follow.id === "string" ? follow.id : undefined;
        if (followId && placed.has(followId)) continue;
        if (follow === message) continue;
        out.push(follow);
        if (followId) placed.add(followId);
      }
      continue;
    }

    out.push(message);
  }

  // 兜底：没能挂上去的消息（问题不在本页）保持原位置，不会被丢掉
  for (const message of messages) {
    if (!out.includes(message)) out.push(message);
  }
  return out;
}
