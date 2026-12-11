import assert from "node:assert/strict";
import test from "node:test";
import type { MemoryRecord } from "../apps/server/src/engine/memory-dedupe.ts";
import {
  buildConsolidatePrompt,
  consolidateMemories,
  parseConsolidatePlan,
  applyConsolidatePlan,
  MIN_MEMORIES_TO_RUN,
  MIN_INTERVAL_MS,
  MIN_NEW_MEMORIES,
} from "../apps/server/src/engine/memory-consolidate.ts";

function memoryStore(seed: MemoryRecord[] = []) {
  const rows = [...seed];
  const logs: Array<Record<string, unknown>> = [];
  return {
    rows,
    logs,
    async list<T>(_: string, kind: string) {
      if (kind === "memories") return rows as unknown as T[];
      if (kind === "memory-log") return logs as unknown as T[];
      if (kind === "memory-consolidate-state") return logs as unknown as T[];
      return [] as unknown as T[];
    },
    async put<T extends { id: string }>(_: string, kind: string, value: T) {
      if (kind === "memories") {
        const at = rows.findIndex((row) => row.id === value.id);
        if (at >= 0) rows[at] = value as unknown as MemoryRecord;
        else rows.push(value as unknown as MemoryRecord);
        return value;
      }
      if (kind === "memory-log" || kind === "memory-consolidate-state") {
        logs.push(value as unknown as Record<string, unknown>);
        return value;
      }
      return value;
    },
    async get<T>(_: string, kind: string, id: string) {
      if (kind === "memories") {
        const row = rows.find((r) => r.id === id);
        return (row as unknown as T) ?? null;
      }
      if (kind === "memory-log" || kind === "memory-consolidate-state") {
        const item = logs.find((l) => l.id === id);
        return (item as unknown as T) ?? null;
      }
      return null;
    },
    async remove(_: string, kind: string, id: string) {
      if (kind === "memories") {
        const at = rows.findIndex((row) => row.id === id);
        if (at >= 0) rows.splice(at, 1);
      }
    },
  };
}

/** 假补全器：记下被调用的次数与提示词，返回预设输出。 */
function fakeComplete(output: string) {
  const calls: string[] = [];
  return {
    calls,
    complete: async (prompt: string): Promise<{ text?: string; error?: string }> => {
      calls.push(prompt);
      return { text: output };
    },
  };
}

/** 造一些测试用的记忆 ID（真实场景下是 sha256） */
function id(text: string): string {
  // 简化：用文本的简单哈希作为 id，保证确定性
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  }
  return `mem_${Math.abs(hash).toString(16).padStart(12, "0")}`;
}

test("buildConsolidatePrompt：生成的提示词包含短标识、文本、明确约束", () => {
  const memories = [
    { id: "abcdef1234567890", text: "用户偏好中文回复" },
    { id: "fedcba0987654321", text: "他要求用中文交流" },
  ];
  const prompt = buildConsolidatePrompt(memories);
  assert.ok(prompt.includes("abcdef123456"));
  assert.ok(prompt.includes("fedcba098765"));
  assert.ok(prompt.includes("用户偏好中文回复"));
  assert.ok(prompt.includes("他要求用中文交流"));
  assert.ok(prompt.includes("只合并语义相同的事实"));
  assert.ok(prompt.includes("拿不准就不要合并"));
  assert.ok(prompt.includes("不要编造新内容"));
  assert.ok(prompt.includes("locked"));
});

test("buildConsolidatePrompt：超过 8KB 会截断并标注", () => {
  // 造一堆长文本
  const longText = "这是一条很长的记忆 ".repeat(200); // ~4000 字符
  const memories = Array.from({ length: 10 }, (_, i) => ({
    id: id(`mem${i}`),
    text: `${longText} 第${i}条`,
  }));
  const prompt = buildConsolidatePrompt(memories);
  // 应该被截断了（总长度 > 8KB）
  assert.ok(prompt.includes("提示词长度限制"));
  assert.ok(prompt.includes("仅列出前"));
});

test("parseConsolidatePlan：合法计划能解析通过", () => {
  const known = ["keep1", "merge1", "merge2"];
  const memories = [
    { id: "keep1", text: "用户偏好中文回复" },
    { id: "merge1", text: "他要求用中文交流" },
    { id: "merge2", text: "请用中文回答我" },
  ];
  const raw = JSON.stringify([
    { keep: "keep1", merge: ["merge1", "merge2"], text: "用户偏好中文回复" },
  ]);
  const plan = parseConsolidatePlan(raw, known, memories);
  assert.equal(plan.length, 1);
  assert.equal(plan[0]!.keep, "keep1");
  assert.deepEqual(plan[0]!.merge, ["merge1", "merge2"]);
  assert.equal(plan[0]!.text, "用户偏好中文回复");
});

test("parseConsolidatePlan：裸 JSON / ```包裹 / 前后有解释 都能认出来", () => {
  const known = ["a", "b"];
  const memories = [
    { id: "a", text: "用户偏好中文" },
    { id: "b", text: "要求中文" },
  ];
  const raw = '[{"keep":"a","merge":["b"],"text":"用户偏好中文"}]';
  assert.deepEqual(parseConsolidatePlan(raw, known, memories), [
    { keep: "a", merge: ["b"], text: "用户偏好中文" },
  ]);
  assert.deepEqual(parseConsolidatePlan(`\`\`\`json\n${raw}\n\`\`\``, known, memories), [
    { keep: "a", merge: ["b"], text: "用户偏好中文" },
  ]);
  assert.deepEqual(parseConsolidatePlan(`好的：\n${raw}\n以上。`, known, memories), [
    { keep: "a", merge: ["b"], text: "用户偏好中文" },
  ]);
});

test("parseConsolidatePlan：垃圾输入一律当空", () => {
  const known = ["a", "b"];
  const memories = [{ id: "a", text: "x" }, { id: "b", text: "y" }];
  assert.deepEqual(parseConsolidatePlan("", known, memories), []);
  assert.deepEqual(parseConsolidatePlan("模型今天不想说话", known, memories), []);
  assert.deepEqual(parseConsolidatePlan("{坏的json", known, memories), []);
  assert.deepEqual(parseConsolidatePlan('{"keep":"a"}', known, memories), []); // 不是数组
});

test("parseConsolidatePlan：未知 id 直接丢弃该组", () => {
  const known = ["a", "b"];
  const memories = [{ id: "a", text: "x" }, { id: "b", text: "y" }];
  const raw = '[{"keep":"a","merge":["unknown"],"text":"x"}]';
  assert.deepEqual(parseConsolidatePlan(raw, known, memories), []);
});

test("parseConsolidatePlan：keep 不在 merge 里且 merge 为空也合法（单条保留）", () => {
  const known = ["a"];
  const memories = [{ id: "a", text: "用户偏好中文" }];
  const raw = '[{"keep":"a","merge":[],"text":"用户偏好中文"}]';
  const plan = parseConsolidatePlan(raw, known, memories);
  assert.equal(plan.length, 1);
  assert.equal(plan[0]!.keep, "a");
  assert.deepEqual(plan[0]!.merge, []);
});

test("parseConsolidatePlan：单组超过 6 条丢弃该组", () => {
  const known = ["keep", "m1", "m2", "m3", "m4", "m5", "m6"];
  const memories = known.map((id) => ({ id, text: id }));
  const raw = JSON.stringify([{ keep: "keep", merge: ["m1", "m2", "m3", "m4", "m5", "m6"], text: "合并后" }]);
  assert.deepEqual(parseConsolidatePlan(raw, known, memories), []);
});

test("parseConsolidatePlan：超过 20 组只取前 20 组", () => {
  const known = ["keep", ...Array.from({ length: 25 }, (_, i) => `m${i}`)];
  const memories = known.map((id) => ({ id, text: `内容${id}` }));
  const groups = Array.from({ length: 25 }, (_, i) => ({ keep: "keep", merge: [`m${i}`], text: `内容keep` }));
  const plan = parseConsolidatePlan(JSON.stringify(groups), known, memories);
  assert.equal(plan.length, 20);
});

test("parseConsolidatePlan：合并后文本引入原文没有的实义字被拦下（inventedChars）", () => {
  const known = ["a", "b"];
  const memories = [
    { id: "a", text: "用户喜欢喝咖啡" },
    { id: "b", text: "偏好美式" },
  ];
  // "茶" 不在源文本里
  const raw = '[{"keep":"a","merge":["b"],"text":"用户喜欢喝茶"}]';
  assert.deepEqual(parseConsolidatePlan(raw, known, memories), []);
});

test("parseConsolidatePlan：功能字不算造词", () => {
  const known = ["a", "b"];
  const memories = [
    { id: "a", text: "用户喜欢喝咖啡" },
    { id: "b", text: "偏好美式" },
  ];
  // "的" 是功能字，源里没有也不拦
  const raw = '[{"keep":"a","merge":["b"],"text":"用户喜欢喝咖啡的"}]';
  const plan = parseConsolidatePlan(raw, known, memories);
  assert.equal(plan.length, 1);
});

test("parseConsolidatePlan：merge 里去重", () => {
  const known = ["a", "b"];
  const memories = [
    { id: "a", text: "用户偏好中文" },
    { id: "b", text: "要求中文" },
  ];
  const raw = '[{"keep":"a","merge":["b","b"],"text":"用户偏好中文"}]';
  const plan = parseConsolidatePlan(raw, known, memories);
  assert.equal(plan.length, 1);
  assert.deepEqual(plan[0]!.merge, ["b"]);
});

test("parseConsolidatePlan：文本为空的组被丢弃", () => {
  const known = ["a", "b"];
  const memories = [{ id: "a", text: "x" }, { id: "b", text: "y" }];
  const raw = '[{"keep":"a","merge":["b"],"text":""}]';
  assert.deepEqual(parseConsolidatePlan(raw, known, memories), []);
});

test("applyConsolidatePlan：两条同义 → 合并成一条，保留 keep 的 id，source 带被合并 id", async () => {
  const keeperId = "keep1";
  const mergeId = "merge1";
  const store = memoryStore([
    { id: keeperId, text: "用户偏好中文回复", source: "用户确认" },
    { id: mergeId, text: "他要求用中文交流", source: "自动沉淀" },
  ]);
  const plan = [{ keep: keeperId, merge: [mergeId], text: "用户偏好中文回复" }];
  const result = await applyConsolidatePlan(store, "owner1", plan, store);

  assert.equal(result.merged.length, 1);
  assert.equal(result.merged[0]!.kept, keeperId);
  assert.deepEqual(result.merged[0]!.dropped, [mergeId]);
  assert.equal(store.rows.length, 1);
  assert.equal(store.rows[0]!.id, keeperId);
  assert.equal(store.rows[0]!.text, "用户偏好中文回复");
  assert.ok(store.rows[0]!.source!.startsWith("consolidated:"));
  assert.ok(store.rows[0]!.source!.includes(keeperId));
  assert.ok(store.rows[0]!.source!.includes(mergeId));
});

test("applyConsolidatePlan：用户亲手写的条目不会被删（只能当 keep）", async () => {
  const userId = "user1"; // source 缺失 = 用户手写
  const autoId = "auto1"; // source = 自动沉淀
  const store = memoryStore([
    { id: userId, text: "用户偏好中文回复" }, // 无 source = 用户手写
    { id: autoId, text: "他要求用中文交流", source: "自动沉淀" },
  ]);
  // 尝试把用户手写的删掉，保留自动沉淀的 → 应该被 guard 拦下
  const plan = [{ keep: autoId, merge: [userId], text: "用户偏好中文回复" }];
  const result = await applyConsolidatePlan(store, "owner1", plan, store);

  assert.equal(result.merged.length, 0);
  assert.equal(result.skippedByGuard.length, 1);
  assert.equal(result.skippedByGuard[0]!.dropped, userId);
  assert.equal(result.skippedByGuard[0]!.keeper, autoId);
  assert.equal(store.rows.length, 2, "用户手写条目不应被删除");
});

test("applyConsolidatePlan：用户手写作为 keep 时，可以合并自动沉淀的副本", async () => {
  const userId = "user1";
  const autoId = "auto1";
  const store = memoryStore([
    { id: userId, text: "用户偏好中文回复" },
    { id: autoId, text: "他要求用中文交流", source: "自动沉淀" },
  ]);
  const plan = [{ keep: userId, merge: [autoId], text: "用户偏好中文回复" }];
  const result = await applyConsolidatePlan(store, "owner1", plan, store);

  assert.equal(result.merged.length, 1);
  assert.equal(store.rows.length, 1);
  assert.equal(store.rows[0]!.id, userId);
});

test("applyConsolidatePlan：合并前写了 memory-log（可用假 store 断言收到 append）", async () => {
  const keeperId = "keep1";
  const mergeId = "merge1";
  const store = memoryStore([
    { id: keeperId, text: "用户偏好中文回复" },
    { id: mergeId, text: "他要求用中文交流", source: "自动沉淀" },
  ]);
  const plan = [{ keep: keeperId, merge: [mergeId], text: "用户偏好中文回复" }];
  await applyConsolidatePlan(store, "owner1", plan, store);

  // 检查 memory-log 里有 dedupe-merge 记录
  const logs = store.logs.filter((l) => l.action === "dedupe-merge") as Array<{
    owner?: string;
    reason?: string;
    before: Array<{ id: string; data?: unknown }>;
    after: unknown[];
  }>;
  assert.equal(logs.length, 1);
  assert.equal(logs[0]!.owner, "owner1");
  assert.equal(logs[0]!.reason, "语义合并：用户偏好中文回复");
  assert.equal(logs[0]!.before.length, 1);
  assert.equal(logs[0]!.before[0]!.id, mergeId);
  assert.ok(logs[0]!.before[0]!.data);
  assert.equal(logs[0]!.after.length, 0);
});

test("consolidateMemories：少于 12 条不跑", async () => {
  const store = memoryStore([
    { id: "1", text: "a" },
    { id: "2", text: "b" },
  ]);
  const fake = fakeComplete('[{"keep":"1","merge":["2"],"text":"a"}]');
  const result = await consolidateMemories(store, "owner1", { complete: fake.complete });
  assert.equal(fake.calls.length, 0);
  assert.ok(result.skipped?.includes("12"));
});

test("consolidateMemories：10 分钟内重复调用不跑", async () => {
  const tenMinutesAgo = new Date(Date.now() - 5 * 60_000).toISOString();
  const store = memoryStore(
    Array.from({ length: 15 }, (_, i) => ({ id: `m${i}`, text: `记忆 ${i}` })),
  );
  // 预设上次运行状态
  await store.put("owner1", "memory-consolidate-state", {
    id: "last-run",
    lastRunAt: tenMinutesAgo,
    lastMemoryCount: 10,
  });
  const fake = fakeComplete('[{"keep":"m0","merge":["m1"],"text":"记忆 0"}]');
  const result = await consolidateMemories(store, "owner1", { complete: fake.complete });
  assert.equal(fake.calls.length, 0);
  assert.ok(result.skipped?.includes("10 分钟"));
});

test("consolidateMemories：自上次以来新增 < 8 条不跑", async () => {
  const tenMinutesAgo = new Date(Date.now() - 15 * 60_000).toISOString();
  const store = memoryStore(
    Array.from({ length: 15 }, (_, i) => ({ id: `m${i}`, text: `记忆 ${i}` })),
  );
  await store.put("owner1", "memory-consolidate-state", {
    id: "last-run",
    lastRunAt: tenMinutesAgo,
    lastMemoryCount: 10, // 只新增了 5 条
  });
  const fake = fakeComplete('[{"keep":"m0","merge":["m1"],"text":"记忆 0"}]');
  const result = await consolidateMemories(store, "owner1", { complete: fake.complete });
  assert.equal(fake.calls.length, 0);
  assert.ok(result.skipped?.includes("新增"));
});

test("consolidateMemories：模型返回未知 id / 凭空造词 / 超过 6 条一组 → 该组被丢弃，其它组照常", async () => {
  const store = memoryStore(
    Array.from({ length: 15 }, (_, i) => ({ id: `m${i}`, text: `记忆 ${i}` })),
  );
  // 三组：第 1 组合法，第 2 组未知 id，第 3 组造词，第 4 组超量
  const raw = JSON.stringify([
    { keep: "m0", merge: ["m1"], text: "记忆 0" }, // 合法
    { keep: "m2", merge: ["unknown"], text: "记忆 2" }, // 未知 id
    { keep: "m3", merge: ["m4"], text: "记忆 3 新词" }, // 造词：新词不在源里
    { keep: "m5", merge: ["m6", "m7", "m8", "m9", "m10", "m11"], text: "记忆 5" }, // 超过 6 条
  ]);
  const fake = fakeComplete(raw);
  const result = await consolidateMemories(store, "owner1", { complete: fake.complete });

  assert.equal(fake.calls.length, 1);
  assert.equal(result.merged?.length, 1, "只有第 1 组应该被执行");
  assert.equal(result.merged?.[0]!.kept, "m0");
});

test("consolidateMemories：合并成功后更新状态、重渲染文件", async () => {
  const store = memoryStore(
    Array.from({ length: 15 }, (_, i) => ({ id: `m${i}`, text: `记忆 ${i}` })),
  );
  const raw = JSON.stringify([{ keep: "m0", merge: ["m1", "m2"], text: "记忆 0" }]);
  const fake = fakeComplete(raw);
  const result = await consolidateMemories(store, "owner1", { complete: fake.complete, logSink: store });

  assert.ok(result.merged);
  assert.equal(result.merged!.length, 1);
  assert.equal(store.rows.length, 13); // 15 - 2 dropped

  // 检查状态已更新
  const state = await store.get("owner1", "memory-consolidate-state", "last-run");
  assert.ok(state);
  assert.equal((state as { lastMemoryCount: number }).lastMemoryCount, store.rows.length);
});

test("consolidateMemories：模型报错只记 skipped，不抛异常", async () => {
  const store = memoryStore(
    Array.from({ length: 15 }, (_, i) => ({ id: `m${i}`, text: `记忆 ${i}` })),
  );
  const fake = fakeComplete("");
  fake.complete = async () => ({ error: "模型过载" });
  const result = await consolidateMemories(store, "owner1", { complete: fake.complete });

  assert.ok(result.skipped?.includes("模型过载"));
  assert.equal(store.rows.length, 15, "库不应被修改");
});

test("consolidateMemories：没有 complete 函数时跳过", async () => {
  const store = memoryStore(
    Array.from({ length: 15 }, (_, i) => ({ id: `m${i}`, text: `记忆 ${i}` })),
  );
  const result = await consolidateMemories(store, "owner1", {});
  assert.ok(result.skipped?.includes("未提供 complete 函数"));
});

test("consolidateMemories：合并时 keeper 是用户手写、被合并的是自动沉淀，允许合并", async () => {
  const store = memoryStore([
    { id: "user1", text: "用户偏好中文回复" }, // 用户手写
    { id: "auto1", text: "他要求用中文交流", source: "自动沉淀" },
    ...Array.from({ length: 13 }, (_, i) => ({ id: `m${i}`, text: `记忆 ${i}` })),
  ]);
  const raw = JSON.stringify([{ keep: "user1", merge: ["auto1"], text: "用户偏好中文回复" }]);
  const fake = fakeComplete(raw);
  const result = await consolidateMemories(store, "owner1", { complete: fake.complete, logSink: store });

  assert.ok(result.merged);
  assert.equal(result.merged!.length, 1);
  assert.equal(store.rows.length, 14); // 15 - 1
  const kept = store.rows.find((r) => r.id === "user1");
  assert.ok(kept);
});

test("consolidateMemories：合并时 keeper 是自动沉淀、被合并的是用户手写，被 guard 拦下", async () => {
  const store = memoryStore([
    { id: "user1", text: "用户偏好中文回复" }, // 用户手写
    { id: "auto1", text: "他要求用中文交流", source: "自动沉淀" },
    ...Array.from({ length: 13 }, (_, i) => ({ id: `m${i}`, text: `记忆 ${i}` })),
  ]);
  const raw = JSON.stringify([{ keep: "auto1", merge: ["user1"], text: "用户偏好中文回复" }]);
  const fake = fakeComplete(raw);
  const result = await consolidateMemories(store, "owner1", { complete: fake.complete, logSink: store });

  assert.ok(result.skippedByGuard);
  assert.equal(result.skippedByGuard!.length, 1);
  assert.equal(store.rows.length, 15, "用户手写条目不应被删除");
});
