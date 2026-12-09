import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HISTORY_BUDGET_CHARS,
  MESSAGE_CLIP_CHARS,
  trimHistory,
} from "../apps/server/src/engine/history.ts";

const user = (content: string) => ({ role: "user", content });
const assistant = (content: string) => ({ role: "assistant", content });

test("trimHistory 只留最近的内容，且最后一条 user 一定在", () => {
  const messages = [
    ...Array.from({ length: 40 }, (_, index) => user(`旧问题 ${index} `.repeat(200))),
    user("最新这一问"),
  ];
  const kept = trimHistory(messages, 4_000);
  assert.ok(kept.length < messages.length, "应该裁掉开头");
  assert.equal(kept.at(-1)?.content, "最新这一问");
  const total = kept.reduce((sum, m) => sum + String(m.content).length, 0);
  assert.ok(total <= 4_000 + MESSAGE_CLIP_CHARS);
});

test("trimHistory 单条过长只留头尾", () => {
  const kept = trimHistory([user("长".repeat(50_000)), assistant("好")], HISTORY_BUDGET_CHARS);
  assert.equal(kept.length, 2);
  assert.ok(String(kept[0]?.content).length <= MESSAGE_CLIP_CHARS + 40);
  assert.match(String(kept[0]?.content), /省略/);
});

test("trimHistory 裁完不以 assistant 开头", () => {
  const kept = trimHistory([assistant("旧回答"), user("问题"), assistant("回答")], 1);
  assert.equal(kept[0]?.role, "user");
});

test("trimHistory 空输入返回空", () => {
  assert.deepEqual(trimHistory([]), []);
});
