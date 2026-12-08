import assert from "node:assert/strict";
import test from "node:test";
import { orderByTurn } from "../packages/domain/src/turn-order.ts";

const msg = (id: string, role: string, extra: Record<string, unknown> = {}) => ({
  id,
  role,
  seq: typeof extra.seq === "number" ? extra.seq : 0,
  ...extra,
});

// 2026-12-08 真机现场：问天气的那一轮在后台跑，期间又聊了别的，答案落到会话末尾。
test("晚到的回答回到它的问题后面", () => {
  const input = [
    msg("u1", "user", { seq: 1 }),
    msg("u2", "user", { seq: 2 }),
    msg("a2", "assistant", { seq: 3 }),
    msg("u3", "user", { seq: 4 }),
    msg("a1", "assistant", { seq: 5, turnOf: "u1" }),
    msg("t1", "tool", { seq: 6, turnOf: "u1" }),
  ];
  const out = orderByTurn(input).map((m) => m.id);
  assert.deepEqual(out, ["u1", "a1", "t1", "u2", "a2", "u3"]);
});

test("没有问题消息在本页时保持原顺序（分页/游标场景）", () => {
  const input = [
    msg("a9", "assistant", { seq: 9, turnOf: "gone" }),
    msg("u3", "user", { seq: 10 }),
  ];
  assert.deepEqual(
    orderByTurn(input).map((m) => m.id),
    ["a9", "u3"],
  );
});

test("没有 turnOf 的老消息一条都不动", () => {
  const input = [msg("u1", "user", { seq: 1 }), msg("a1", "assistant", { seq: 2 })];
  assert.deepEqual(
    orderByTurn(input).map((m) => m.id),
    ["u1", "a1"],
  );
});

test("一轮的多条消息保持它们自己的相对顺序", () => {
  const input = [
    msg("u1", "user", { seq: 1 }),
    msg("u2", "user", { seq: 2 }),
    msg("t1", "assistant", { seq: 5, turnOf: "u1" }),
    msg("t2", "assistant", { seq: 6, turnOf: "u1" }),
    msg("t3", "tool", { seq: 7, turnOf: "u1" }),
  ];
  assert.deepEqual(
    orderByTurn(input).map((m) => m.id),
    ["u1", "t1", "t2", "t3", "u2"],
  );
});
