import assert from "node:assert/strict";
import test from "node:test";
import {
  messageText,
  queryTerms,
  searchHistory,
} from "../apps/server/src/engine/history-search.ts";
import type { MemoryRecord } from "../apps/server/src/engine/memory-dedupe.ts";
import {
  resetSedimentThrottle,
  sedimentTurnMemories,
} from "../apps/server/src/engine/memory-sediment.ts";

function memoryStore(seed: MemoryRecord[] = []) {
  const rows = [...seed];
  return {
    rows,
    async list<T>(_: string, __: string) {
      return rows as unknown as T[];
    },
    async put<T extends { id: string }>(_: string, __: string, value: T) {
      const at = rows.findIndex((row) => row.id === value.id);
      if (at >= 0) rows[at] = value as unknown as MemoryRecord;
      else rows.push(value as unknown as MemoryRecord);
      return value;
    },
    async remove(_: string, __: string, id: string) {
      const at = rows.findIndex((row) => row.id === id);
      if (at >= 0) rows.splice(at, 1);
    },
  };
}

test("searchHistory：多个词都要出现，命中多条按分数与时间排序", () => {
  const records = [
    {
      id: "t1",
      messages: [
        {
          id: "m1",
          role: "user",
          content: "周末想去成都吃火锅",
          createdAt: "2026-12-01T10:00:00Z",
        },
        {
          id: "m2",
          role: "assistant",
          content: "成都哪家火锅？",
          createdAt: "2026-12-01T10:01:00Z",
        },
      ],
    },
    {
      id: "t2",
      messages: [
        {
          id: "m3",
          role: "user",
          content: "火锅底料买哪个牌子",
          createdAt: "2026-12-05T10:00:00Z",
        },
      ],
    },
  ];
  const hit = searchHistory(records, "成都 火锅");
  assert.equal(hit.length, 2);
  assert.deepEqual(new Set(hit.map((item) => item.messageId)), new Set(["m1", "m2"]));
  assert.equal(hit[0]!.threadId, "t1");
  assert.match(hit[0]!.snippet, /成都/);

  const all = searchHistory(records, "火锅");
  assert.equal(all.length, 3);
  // 同分按时间新的在前
  assert.equal(all[0]!.messageId, "m3");
});

test("searchHistory：parts 数组正文也能摊平后搜到", () => {
  const records = [
    {
      id: "t1",
      messages: [
        {
          id: "m1",
          role: "user",
          content: [
            { type: "text", text: "对花生过敏" },
            { type: "text", text: "别点花生酱" },
          ],
          createdAt: "2026-12-02T10:00:00Z",
        },
      ],
    },
  ];
  assert.equal(messageText(records[0]!.messages[0]!.content), "对花生过敏 别点花生酱");
  assert.equal(searchHistory(records, "花生").length, 1);
});

test("searchHistory：空查询与无命中都返回空数组", () => {
  const records = [{ id: "t1", messages: [{ id: "m1", role: "user", content: "你好" }] }];
  assert.deepEqual(searchHistory(records, "   "), []);
  assert.deepEqual(searchHistory(records, "不存在"), []);
  assert.deepEqual(queryTerms("A  a b"), ["a", "b"]);
});

test("沉淀写下的记忆带出处：线程、消息 id、时间", async () => {
  resetSedimentThrottle();
  const store = memoryStore();
  await sedimentTurnMemories(store, "owner-1", "我改名叫白虎了", "记住了，白虎。", {
    complete: async () => ({ text: JSON.stringify({ add: ["改名叫白虎"], revise: [] }) }),
    source: {
      threadId: "thread-9",
      messageIds: ["msg-user-1", "msg-assistant-1"],
      at: "2026-12-08T12:00:00.000Z",
    },
  });
  const row = store.rows.find((memory) => memory.text === "改名叫白虎");
  assert.ok(row, "应当写入一条记忆");
  assert.equal(row!.threadId, "thread-9");
  assert.deepEqual(row!.sourceMessageIds, ["msg-user-1", "msg-assistant-1"]);
  assert.equal(row!.createdAt, "2026-12-08T12:00:00.000Z");
  assert.equal(row!.kind, "fact");
});

test("修正记忆保留改写链：旧文本进 revisions，新出处覆盖", async () => {
  resetSedimentThrottle();
  const store = memoryStore([
    {
      id: "mem-1",
      text: "喜欢喝美式",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
      sourceMessageIds: ["old-msg"],
      temp: 2,
    },
  ]);
  await sedimentTurnMemories(store, "owner-2", "我现在改喝拿铁了", "好，改成拿铁。", {
    complete: async () => ({
      text: JSON.stringify({ add: [], revise: [{ id: "mem-1", text: "喜欢喝拿铁" }] }),
    }),
    source: { threadId: "thread-2", messageIds: ["new-msg"], at: "2026-12-08T13:00:00.000Z" },
  });
  const row = store.rows.find((memory) => memory.id === "mem-1");
  assert.equal(row!.text, "喜欢喝拿铁");
  assert.deepEqual(row!.sourceMessageIds, ["new-msg"]);
  const revisions = row!.revisions as { text: string; sourceMessageIds: string[] }[];
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0]!.text, "喜欢喝美式");
  assert.deepEqual(revisions[0]!.sourceMessageIds, ["old-msg"]);
});
