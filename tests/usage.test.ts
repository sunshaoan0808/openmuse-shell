import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregateUsage, recordUsage } from "../apps/server/src/engine/usage.ts";

function memoryStore() {
  const rows: Record<string, unknown>[] = [];
  return {
    rows,
    async put(_: string, kind: string, value: unknown) {
      if (kind === "usage") rows.push(value as Record<string, unknown>);
      return value;
    },
    async list() {
      return rows as never[];
    },
    async get() {
      return null;
    },
    async remove() {},
    async scan() {
      return [];
    },
    async close() {},
  };
}

test("recordUsage 把 usage 数组累加后落一条", async () => {
  const db = memoryStore();
  await recordUsage(db as never, "o", "task", "m", {
    threadId: "t1",
    usage: [
      { inputTokens: 100, outputTokens: 10, cachedInputTokens: 50 },
      { inputTokens: 20, outputTokens: 5, cachedInputTokens: 0 },
    ],
  });
  assert.equal(db.rows.length, 1);
  const row = db.rows[0] as {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
  };
  assert.equal(row.inputTokens, 120);
  assert.equal(row.outputTokens, 15);
  assert.equal(row.cachedInputTokens, 50);
});

test("没有 usage 或全为 0 时不写账", async () => {
  const db = memoryStore();
  await recordUsage(db as never, "o", "chat", "m", { usage: [] });
  await recordUsage(db as never, "o", "chat", "m", {
    usage: [{ inputTokens: 0, outputTokens: 0 }],
  });
  assert.equal(db.rows.length, 0);
});

test("aggregateUsage 按天聚合并补齐空日期", async () => {
  const db = memoryStore();
  const today = new Date().toISOString().slice(0, 10);
  await recordUsage(db as never, "o", "task", "m", {
    usage: [{ inputTokens: 30, outputTokens: 3, cachedInputTokens: 0 }],
  });
  await recordUsage(db as never, "o", "chat", "m", {
    usage: [{ inputTokens: 10, outputTokens: 1, cachedInputTokens: 0 }],
  });
  const summary = await aggregateUsage(db as never, "o", 7);
  assert.equal(summary.days.length, 7);
  assert.equal(summary.days.at(-1)!.date, today);
  assert.equal(summary.days.at(-1)!.inputTokens, 40);
  assert.equal(summary.totals.calls, 2);
  assert.equal(summary.days[0]!.inputTokens, 0);
});
