import assert from "node:assert/strict";
import { test } from "node:test";
import { isOwnedTerminalTurn } from "../apps/mobile/src/run-watchdog.ts";

test("上一轮的 succeeded 不算本轮的终态", () => {
  assert.equal(
    isOwnedTerminalTurn({ status: "succeeded", userMessageId: "old" }, "new", Date.now()),
    false,
  );
});
test("同一条消息的终态才算", () => {
  const now = Date.now();
  assert.equal(
    isOwnedTerminalTurn(
      { status: "succeeded", userMessageId: "new", startedAt: new Date(now).toISOString() },
      "new",
      now,
    ),
    true,
  );
});
test("没有本地消息时按旧逻辑收回", () => {
  assert.equal(isOwnedTerminalTurn({ status: "failed" }, "", Date.now()), true);
  assert.equal(isOwnedTerminalTurn({ status: "running" }, "", Date.now()), false);
});
