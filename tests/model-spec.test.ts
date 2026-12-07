/**
 * 模型规格：裸名必须补成 `provider/model`。
 *
 * 现场：`.env` 写 `MODEL=deepseek-v4.1-flash`（没有 provider 前缀）。
 * 聊天走 mastra，它自己解析，所以一直正常；任务 worker 走 tanstack，
 * `adapter()` 硬要求 provider 前缀，于是每个委派都失败：
 *   Invalid model string "deepseek-v4.1-flash"
 * 用户看到的是「发任务没反应 / worker 启动失败」。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { modelSpec } from "../apps/server/src/config.ts";

test("裸模型名补 openai/ 前缀", () => {
  assert.equal(modelSpec("deepseek-v4.1-flash"), "openai/deepseek-v4.1-flash");
});

test("已带 provider 的原样返回", () => {
  assert.equal(modelSpec("openai/gpt-5"), "openai/gpt-5");
  assert.equal(modelSpec("anthropic/claude-sonnet-4.5"), "anthropic/claude-sonnet-4.5");
});

test("空值回落到占位，不抛异常", () => {
  assert.equal(modelSpec(undefined), "openai/unconfigured");
  assert.equal(modelSpec("   "), "openai/unconfigured");
});
