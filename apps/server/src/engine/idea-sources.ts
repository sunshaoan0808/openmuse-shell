/**
 * 灵感来源：除了「连接的应用」，还要从**任务**和**聊天内容**里长出来。
 *
 * 这里只做可解释的确定性抽取（不调模型）：
 * - 同一个领域在聊天里被反复问 → 建议做成定时/常驻
 * - 用户说过「每天/每周/提醒我/以后都」但没落成任务 → 建议设成提醒
 * - 同类任务在一周内反复跑 → 建议固化成计划
 *
 * 纯函数，便于单测；调用方负责落库与去重。
 */

/** 聊天里的领域桶：命中即归桶，便于统计「最近老在问什么」。 */
const BUCKETS: { key: string; label: string; pattern: RegExp }[] = [
  { key: "weather", label: "天气", pattern: /天气|气温|下雨|空气质量/ },
  { key: "market", label: "行情", pattern: /股价|行情|基金|大盘|汇率|比特币/ },
  { key: "news", label: "新闻", pattern: /新闻|资讯|头条|发生了什么/ },
  { key: "mail", label: "邮件", pattern: /邮件|收件箱|邮箱/ },
  { key: "schedule", label: "日程", pattern: /日程|会议|行程|安排/ },
  { key: "travel", label: "出行", pattern: /机票|高铁|酒店|行程规划|攻略/ },
];

/** 「要不要设成定时」的信号词。 */
const SCHEDULING = /每天|每日|每周|每月|定时|提醒我|到点|以后都|往后都|固定/;

export interface ChatMessageLike {
  role?: string;
  content?: unknown;
}

export function bucketOf(text: string): { key: string; label: string } | null {
  for (const bucket of BUCKETS)
    if (bucket.pattern.test(text)) return { key: bucket.key, label: bucket.label };
  return null;
}

/**
 * 反复问的领域：同一桶在最近的消息里出现至少 `minCount` 次。
 *
 * @param messages 聊天消息（只用 user 的）
 * @param minCount 触发阈值
 */
export function findRecurringIntents(
  messages: readonly ChatMessageLike[],
  minCount = 3,
): { key: string; label: string; count: number; sample: string }[] {
  const hits = new Map<string, { label: string; count: number; sample: string }>();
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = typeof message.content === "string" ? message.content.trim() : "";
    if (!text) continue;
    const bucket = bucketOf(text);
    if (!bucket) continue;
    const entry = hits.get(bucket.key) ?? { label: bucket.label, count: 0, sample: text };
    entry.count += 1;
    hits.set(bucket.key, entry);
  }
  return [...hits.entries()]
    .filter(([, entry]) => entry.count >= minCount)
    .map(([key, entry]) => ({ key, label: entry.label, count: entry.count, sample: entry.sample }))
    .sort((a, b) => b.count - a.count);
}

/** 说过「每天/提醒我」这类话、但没有对应任务的原始句子（去重、截断）。 */
export function findSchedulingCandidates(
  messages: readonly ChatMessageLike[],
  limit = 2,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = typeof message.content === "string" ? message.content.trim() : "";
    if (!text || text.length > 200 || !SCHEDULING.test(text)) continue;
    const key = text.replace(/\s+/g, " ").slice(0, 60);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text.slice(0, 120));
  }
  return out.slice(-limit);
}

export interface TaskLike {
  kind?: string;
  title?: string;
  prompt?: string;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * 一周内反复跑的同类任务：同类成功任务 ≥ `minCount` 次，说明这是常规工作。
 *
 * @param tasks 任务列表
 * @param now 当前时间（毫秒，便于测试注入）
 */
export function findRecurringTaskKinds(
  tasks: readonly TaskLike[],
  now: number,
  minCount = 3,
  days = 7,
): { kind: string; count: number; titles: string[] }[] {
  const since = now - days * 24 * 3600_000;
  const byKind = new Map<string, { count: number; titles: string[] }>();
  for (const task of tasks) {
    if (task.status !== "succeeded" || !task.kind) continue;
    const at = Date.parse(task.updatedAt ?? task.createdAt ?? "");
    if (!Number.isFinite(at) || at < since) continue;
    const entry = byKind.get(task.kind) ?? { count: 0, titles: [] };
    entry.count += 1;
    if (entry.titles.length < 3) entry.titles.push((task.title ?? task.prompt ?? "").slice(0, 40));
    byKind.set(task.kind, entry);
  }
  return [...byKind.entries()]
    .filter(([, entry]) => entry.count >= minCount)
    .map(([kind, entry]) => ({ kind, count: entry.count, titles: entry.titles }))
    .sort((a, b) => b.count - a.count);
}
