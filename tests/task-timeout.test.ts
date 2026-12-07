/**
 * 任务超时按 kind 区分。
 *
 * 原来全局 15 分钟：调研类实测 6~9 分钟，余量太薄，一次重查询就顶到上限
 * （12:38 那条任务就是 15 分钟被杀）。监控只做一次页面比对，不需要那么长。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { taskTimeoutMs } from "../apps/server/src/engine/model.ts";

test("调研类任务给到 25 分钟", () => {
  assert.equal(taskTimeoutMs("agent", undefined), 25 * 60_000);
});

test("监控类缩短到 8 分钟", () => {
  assert.equal(taskTimeoutMs("monitor", undefined), 8 * 60_000);
});

test("文档 / 计划 / 财务保持 15 分钟", () => {
  for (const kind of ["document", "plan", "finance", undefined]) {
    assert.equal(taskTimeoutMs(kind, undefined), 15 * 60_000, String(kind));
  }
});

test("MODEL_TIMEOUT_MS 仍可统一覆盖", () => {
  assert.equal(taskTimeoutMs("monitor", "60000"), 60_000);
  assert.equal(taskTimeoutMs("agent", 120_000), 120_000);
  // 非法值不生效，回落到 kind 默认
  assert.equal(taskTimeoutMs("agent", "abc"), 25 * 60_000);
  assert.equal(taskTimeoutMs("agent", ""), 25 * 60_000);
});
