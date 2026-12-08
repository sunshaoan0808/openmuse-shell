/**
 * 顶栏任务选择的回归测试。
 *
 * 现场：几轮前遗留的 `waiting_input` 一直占着顶栏（显示「还缺信息 · 注册 fish.audio」），
 * 新起的运行中任务在栏上完全看不见，只有点进去才看到实时动态。
 *
 * 根因不是轮询：`App.tsx` 用 `data.tasks.find(...)` 取，服务端按插入序返回，
 * 命中的永远是最早那条。选择逻辑抽到 `pickActiveTask` 后由这里钉住。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentTask } from "../../../packages/domain/src/agent.ts";
import { pickActiveTask } from "../src/active-task.ts";

const NOW = Date.parse("2026-12-07T16:00:00Z");

function task(over: Partial<AgentTask> & { id: string }): AgentTask {
  return {
    kind: "agent",
    title: over.id,
    prompt: "",
    status: "running",
    plan: [],
    createdAt: "2026-12-07T15:00:00Z",
    updatedAt: "2026-12-07T15:30:00Z",
    ...over,
  } as AgentTask;
}

test("旧 waiting_input 不压过新的运行中任务", () => {
  const tasks = [
    task({ id: "old", status: "waiting_input", updatedAt: "2026-12-07T12:00:00Z" }),
    task({ id: "now", status: "running", updatedAt: "2026-12-07T15:59:00Z" }),
  ];
  assert.equal(pickActiveTask(tasks, { now: NOW })?.id, "now");
});

test("运行中任务优先于还没走完的 waiting_input", () => {
  // 实测现场：14:06 的主动调研任务停在 waiting_input，15:50 起的注册任务在跑；
  // 旧逻辑（waiting_* 一律优先 + 插入序 find）让顶栏一直显示前者。
  const tasks = [
    task({ id: "asking", status: "waiting_input", updatedAt: "2026-12-07T15:50:00Z" }),
    task({ id: "now", status: "running", updatedAt: "2026-12-07T15:55:00Z" }),
  ];
  assert.equal(pickActiveTask(tasks, { now: NOW })?.id, "now");
});

test("没有运行中任务时，waiting_input 仍然顶上来", () => {
  const tasks = [
    task({ id: "asking", status: "waiting_input", updatedAt: "2026-12-07T15:50:00Z" }),
    task({ id: "done", status: "succeeded", updatedAt: "2026-12-07T15:59:00Z" }),
  ];
  assert.equal(pickActiveTask(tasks, { now: NOW })?.id, "asking");
});

test("等待确认排在等待信息之前", () => {
  const tasks = [
    task({ id: "input", status: "waiting_input", updatedAt: "2026-12-07T15:58:00Z" }),
    task({ id: "approval", status: "waiting_approval", updatedAt: "2026-12-07T15:50:00Z" }),
  ];
  assert.equal(pickActiveTask(tasks, { now: NOW })?.id, "approval");
});

test("同优先级看当前会话，再看更新时间", () => {
  const tasks = [
    task({
      id: "other",
      status: "running",
      threadId: "t-other",
      updatedAt: "2026-12-07T15:59:30Z",
    }),
    task({ id: "mine", status: "running", threadId: "t-mine", updatedAt: "2026-12-07T15:40:00Z" }),
  ];
  assert.equal(pickActiveTask(tasks, { threadId: "t-mine", now: NOW })?.id, "mine");
  const sameThread = [
    task({ id: "older", status: "running", threadId: "t-mine", updatedAt: "2026-12-07T15:40:00Z" }),
    task({ id: "newer", status: "running", threadId: "t-mine", updatedAt: "2026-12-07T15:55:00Z" }),
  ];
  assert.equal(pickActiveTask(sameThread, { threadId: "t-mine", now: NOW })?.id, "newer");
});

test("没有活动任务时返回 undefined", () => {
  const tasks = [
    task({ id: "done", status: "succeeded" }),
    task({ id: "dead", status: "cancelled" }),
  ];
  assert.equal(pickActiveTask(tasks, { now: NOW }), undefined);
});
