import assert from "node:assert/strict";
import { test } from "node:test";
import {
  countEscalation,
  escalationLevel,
  escalationTag,
} from "../apps/server/src/engine/escalation.ts";

test("同一件事第二次起降级为通知", () => {
  assert.equal(escalationLevel(0), "decide");
  assert.equal(escalationLevel(1), "notify");
  assert.equal(escalationLevel(5), "notify");
});

test("计数按 subject 分开：换个问题仍然会打断", () => {
  const first = countEscalation(undefined, "deploy_target");
  assert.equal(first.level, "decide");
  const again = countEscalation(first.next, "deploy_target");
  assert.equal(again.level, "notify");
  const other = countEscalation(again.next, "login_account");
  assert.equal(other.level, "decide", "不同 subject 不该被前一个的计数带累");
});

test("没有 subject 的老行为：每次都打断，也不写计数", () => {
  const first = countEscalation(undefined, undefined);
  const second = countEscalation(first.next, undefined);
  assert.equal(first.level, "decide");
  assert.equal(second.level, "decide");
  assert.deepEqual(second.next, {});
});

test("escalationTag 稳定、去掉空白、限长", () => {
  assert.equal(escalationTag(" deploy target "), "[deploy-target]");
  assert.equal(escalationTag(""), "");
  assert.equal(escalationTag("x".repeat(80)).length, 42);
});
