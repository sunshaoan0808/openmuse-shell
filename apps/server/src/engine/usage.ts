/**
 * 用量账本：把每一轮模型调用的 token 记下来。
 *
 * 数据来源是 AG-UI 的 RUN_FINISHED 事件（实测带 usage 数组）：
 *   {"type":"RUN_FINISHED","usage":[{"inputTokens":7992,"outputTokens":309,
 *     "totalTokens":8301,"cachedInputTokens":7680}]}
 * 网关（cpa）没有用量接口，所以账本只能自己记 —— 这也是唯一能对得上的数。
 */
import { randomUUID } from "node:crypto";
import type { Store } from "../db.ts";

export interface UsageRecord {
  id: string;
  at: string;
  owner: string;
  threadId?: string;
  /** chat = 聊天（mastra），task = 任务（tanstack） */
  source: "chat" | "task";
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export interface UsageEvent {
  threadId?: string;
  usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number }[];
}

/** 从 RUN_FINISHED 事件里取用量并落库；取不到就安静跳过。 */
export async function recordUsage(
  db: Store,
  owner: string,
  source: UsageRecord["source"],
  model: string | undefined,
  event: UsageEvent,
): Promise<void> {
  const entries = event.usage ?? [];
  if (!entries.length) return;
  const totals = entries.reduce<{
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
  }>(
    (acc, item) => ({
      inputTokens: acc.inputTokens + (item.inputTokens ?? 0),
      outputTokens: acc.outputTokens + (item.outputTokens ?? 0),
      cachedInputTokens: acc.cachedInputTokens + (item.cachedInputTokens ?? 0),
    }),
    { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
  );
  if (totals.inputTokens === 0 && totals.outputTokens === 0) return;
  const record: UsageRecord = {
    id: randomUUID(),
    at: new Date().toISOString(),
    owner,
    threadId: event.threadId,
    source,
    model,
    ...totals,
  };
  await db.put(owner, "usage", record);
}

export interface UsageDay {
  date: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  calls: number;
}

export interface UsageSummary {
  days: UsageDay[];
  totals: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    calls: number;
  };
}

/** 按天聚合（UTC 日期），最近 N 天，缺的日期补 0。 */
export async function aggregateUsage(db: Store, owner: string, days = 30): Promise<UsageSummary> {
  const records = await db.list<UsageRecord>(owner, "usage");
  const since = Date.now() - days * 86_400_000;
  const buckets = new Map<string, UsageDay>();

  for (let index = days - 1; index >= 0; index -= 1) {
    const date = new Date(Date.now() - index * 86_400_000).toISOString().slice(0, 10);
    buckets.set(date, {
      date,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      calls: 0,
    });
  }

  for (const record of records) {
    const at = Date.parse(record.at);
    if (Number.isNaN(at) || at < since) continue;
    const date = record.at.slice(0, 10);
    const bucket = buckets.get(date) ?? {
      date,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      calls: 0,
    };
    bucket.inputTokens += record.inputTokens;
    bucket.outputTokens += record.outputTokens;
    bucket.cachedInputTokens += record.cachedInputTokens;
    bucket.calls += 1;
    buckets.set(date, bucket);
  }

  const list = [...buckets.values()].sort((a, b) => a.date.localeCompare(b.date));
  const totals = list.reduce(
    (acc, day) => ({
      inputTokens: acc.inputTokens + day.inputTokens,
      outputTokens: acc.outputTokens + day.outputTokens,
      cachedInputTokens: acc.cachedInputTokens + day.cachedInputTokens,
      calls: acc.calls + day.calls,
    }),
    { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, calls: 0 },
  );
  return { days: list, totals };
}
