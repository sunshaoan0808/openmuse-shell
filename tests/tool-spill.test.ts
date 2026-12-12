import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dedupeKey,
  shapeToolResult,
  TOOL_TURN_BUDGET_CHARS,
  TOOL_RESULT_LIMIT_CHARS,
} from "../apps/server/src/engine/model.ts";

test("小结果原样返回", () => {
  const out = shapeToolResult("普通输出", 0);
  assert.equal(out.keep, true);
  assert.equal(out.shown, "普通输出");
});

test("单条超过上限：只回前 1200 字并标 single", () => {
  const text = "字".repeat(TOOL_RESULT_LIMIT_CHARS + 1);
  const out = shapeToolResult(text, 0);
  assert.equal(out.keep, false);
  assert.equal(out.reason, "single");
  assert.match(out.shown, /已省略 /);
  assert.ok(out.shown.length <= TOOL_RESULT_LIMIT_CHARS + 40);
});

test("本轮预算用尽：后续结果只回前 400 字并标 budget", () => {
  const text = "b".repeat(2_000);
  const out = shapeToolResult(text, TOOL_TURN_BUDGET_CHARS - 100);
  assert.equal(out.keep, false);
  assert.equal(out.reason, "budget");
  assert.equal(out.shown.length, 400);
});

test("正好等于上限仍然原样返回", () => {
  const text = "x".repeat(TOOL_RESULT_LIMIT_CHARS);
  assert.equal(shapeToolResult(text, 0).keep, true);
});

test("去重键对参数顺序不敏感，且只作用于只读工具", () => {
  assert.equal(
    dedupeKey("browse_web", { url: "https://a", read: 2 }),
    dedupeKey("browse_web", { read: 2, url: "https://a" }),
  );
  assert.equal(dedupeKey("workspace_write_file", { path: "a" }), null);
  assert.notEqual(dedupeKey("browse_web", { url: "a" }), dedupeKey("browse_web", { url: "b" }));
});
