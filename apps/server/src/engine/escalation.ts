/**
 * 请示的分级（照 OPC 的 escalationLevel / escalationTag）。
 *
 * 现场：一个任务卡在同一件事上，反反复复问你「要不要用这个账号」「这个字段填什么」。
 * 每问一次，你就得放下手上的事一次；问第二遍时它其实已经知道答案该怎么猜了。
 *
 * 规则：
 *   - 同一件事（subject 相同）第一次：decide（打断你）
 *   - 第二次及以后：notify（只记一条，按最合理的默认值继续）
 *   - 没写 subject 的请示不计数（老行为），仍然每次都打断——
 *     不然「换个问题问」会被误判成重复。
 */

export type EscalationLevel = "decide" | "notify";

/** 同一件事最多按「打断」处理几次。 */
export const MAX_DECIDE = 1;

/** `[subject]` 标签：稳定、短、可比较。 */
export function escalationTag(subject: string | undefined): string {
  const name = (subject ?? "").trim().replace(/\s+/g, "-").slice(0, 40);
  return name ? `[${name}]` : "";
}

/** 这条请示该不该打断用户。 */
export function escalationLevel(previousAsks: number): EscalationLevel {
  return previousAsks < MAX_DECIDE ? "decide" : "notify";
}

export type EscalationCounts = Record<string, number>;

/** 记一次请示，返回新的计数表（不原地改，方便放进 checkpoint）。 */
export function countEscalation(
  counts: EscalationCounts | undefined,
  subject: string | undefined,
): { level: EscalationLevel; next: EscalationCounts; previous: number } {
  const tag = escalationTag(subject);
  if (!tag) return { level: "decide", next: { ...(counts ?? {}) }, previous: 0 };
  const previous = counts?.[tag] ?? 0;
  return {
    level: escalationLevel(previous),
    next: { ...(counts ?? {}), [tag]: previous + 1 },
    previous,
  };
}
