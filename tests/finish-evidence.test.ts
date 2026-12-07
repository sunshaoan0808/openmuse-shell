/**
 * T4：完成必须有证据。
 *
 * 现场：任务跑了五轮续跑，最后只写一句「我重新点 Continue 再试」，就被标成 succeeded，
 * key 一个没有、文件也没写。现在 finish_task 的 evidence 是必填，空证据直接过不了 schema。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync("apps/server/src/engine/model.ts", "utf8");

test("finish_task 要求 evidence 且至少一条", () => {
  const start = source.indexOf('"finish_task",');
  assert.ok(start > 0, "没找到 finish_task 定义");
  const block = source.slice(start, start + 1400);
  assert.match(block, /evidence:\s*z\s*\.array/, "evidence 不是数组参数");
  assert.match(block, /\.min\(1\)/, "evidence 没有最小条数");
});

test("证据会写进任务，完成结果可追溯", () => {
  const start = source.indexOf('"finish_task",');
  const block = source.slice(start, start + 2200);
  assert.match(block, /evidence: \[\.\.\.task\.evidence, \.\.\.cited\]/, "证据没进 checkpoint");
  assert.match(block, /kind: "user" as const/, "声明类证据应记为 user");
});
