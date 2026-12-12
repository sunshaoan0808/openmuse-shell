import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findRecurringIntents,
  findRecurringTaskKinds,
  findSchedulingCandidates,
} from "../apps/server/src/engine/idea-sources.ts";

test("聊天里反复问天气 → 出一条灵感", () => {
  const messages = [
    { role: "user", content: "西安今天天气怎么样" },
    { role: "assistant", content: "……" },
    { role: "user", content: "明天天气呢" },
    { role: "user", content: "这周会下雨吗" },
  ];
  const found = findRecurringIntents(messages, 3);
  assert.equal(found.length, 1);
  assert.equal(found[0].key, "weather");
  assert.equal(found[0].count, 3);
});

test("只问一两次不触发", () => {
  assert.deepEqual(findRecurringIntents([{ role: "user", content: "天气" }], 3), []);
});

test("说过「提醒我」但没有任务 → 候选句", () => {
  const found = findSchedulingCandidates([
    { role: "user", content: "以后每天早上提醒我看一下邮件" },
    { role: "user", content: "今天几号" },
  ]);
  assert.equal(found.length, 1);
  assert.match(found[0], /提醒我/);
});

test("一周内同类成功任务 ≥3 次 → 固化成常规", () => {
  const now = Date.parse("2026-12-12T00:00:00Z");
  const tasks = [1, 2, 3].map((i) => ({
    kind: "document" as const,
    title: `整理第 ${i} 份报告`,
    status: "succeeded" as const,
    updatedAt: new Date(now - i * 24 * 3600_000).toISOString(),
  }));
  const found = findRecurringTaskKinds(tasks, now, 3);
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, "document");
  assert.equal(found[0].count, 3);
});

test("失败任务与超出一周的不算", () => {
  const now = Date.parse("2026-12-12T00:00:00Z");
  const tasks = [
    { kind: "document" as const, status: "failed" as const, updatedAt: new Date(now).toISOString() },
    { kind: "document" as const, status: "succeeded" as const, updatedAt: new Date(now - 30 * 86400_000).toISOString() },
  ];
  assert.deepEqual(findRecurringTaskKinds(tasks, now, 2), []);
});
