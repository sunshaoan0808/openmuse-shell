import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, before, after } from "node:test";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { AgentService } from "../apps/server/src/engine/service.ts";
import { WorkspaceService } from "../apps/server/src/workspace.ts";
import { Files } from "../apps/server/src/files.ts";
import { ActionService } from "../apps/server/src/actions.ts";
import { BrowserService } from "../apps/server/src/browser.ts";
import { ComputerService } from "../apps/server/src/computer.ts";
import { SearchService } from "../apps/server/src/search.ts";
import { createAuth } from "../apps/server/src/auth.ts";
import type { Config } from "../apps/server/src/config.ts";
import type { AgentTask } from "../packages/domain/src/agent.ts";

let db: Store;
let service: AgentService;
let directory: string;
let config: Config;

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  const now = new Date().toISOString();
  return {
    id: overrides.id ?? "task1",
    title: overrides.title ?? "Test task",
    prompt: overrides.prompt ?? "Test prompt",
    kind: overrides.kind ?? "agent",
    status: overrides.status ?? "queued",
    plan: [],
    evidence: [],
    input: {},
    state: {},
    createdAt: now,
    updatedAt: now,
    attempts: 0,
    leaseId: null,
    leaseUntil: null,
    artifactIds: [],
    ...overrides,
  };
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openmuse-task-ownership-"));
  db = await createStore({ dataDir: join(directory, "db") });

  config = {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: ["http://localhost:8081"],
  };

  const auth = await createAuth(db, config);
  const files = new Files(db, config, auth);
  const workspace = new WorkspaceService(db, config, files, new (await import("../apps/server/src/google-auth.ts")).GoogleAuth(db, config));
  const actions = new ActionService(db, {
    execute: (owner, input, connectionId, targetVersion) => workspace.execute(owner, input, connectionId, targetVersion),
    prepare: (owner, input, connectionId) => workspace.prepare(owner, input, connectionId),
    connected: (owner) => workspace.connected(owner),
    connection: (owner) => workspace.connection(owner),
  });
  const browser = new BrowserService(db, config, auth, files);
  const computer = new ComputerService(db, config);
  const search = new SearchService(config, browser);

  service = new AgentService(db, config, workspace, files, actions, browser, computer, search);
});

after(async () => {
  await db.close();
  await rm(directory, { recursive: true, force: true });
});

test("第二次同 threadId 派任务：不新建，返回已有任务并标记 merged=true", async () => {
  const owner = "test-owner";

  // 创建第一个任务
  const first = await service.createTask(owner, {
    prompt: "第一个任务",
    threadId: "thread-123",
  });

  assert.equal(first.merged, false);
  assert.equal(first.threadId, "thread-123");
  assert.equal(first.owner, "thread-123");
  assert.equal(first.prompt, "第一个任务");

  // 同一 threadId 再次创建任务
  const second = await service.createTask(owner, {
    prompt: "第二个任务",
    threadId: "thread-123",
  });

  // 应该返回同一个任务，merged=true
  assert.equal(second.merged, true);
  assert.equal(second.id, first.id);
  assert.ok(second.prompt.includes("第一个任务"));
  assert.ok(second.prompt.includes("第二个任务"));
  assert.ok(second.prompt.includes("[用户追加]"));

  // 数据库里只有一个任务
  const tasks = await db.list<AgentTask>(owner, "tasks");
  assert.equal(tasks.length, 1);

  // 应该有一条合并事件
  const events = await db.list<{ kind?: string; title?: string; detail?: string }>(
      owner,
      "run-events",
    );
  const mergeEvent = events.find((e) => e.kind === "status" && e.title === "任务已合并");
  assert.ok(mergeEvent, "应该有合并事件");
  assert.ok(String(mergeEvent.detail).includes("并入同一会话的新任务"));
});

test("同 threadId 但已有任务在 waiting_input：把新 prompt 当作回答", async () => {
  const owner = "test-owner-2";

  // 创建一个 waiting_input 状态的任务
  const task = makeTask({
    id: "waiting-task",
    threadId: "thread-waiting",
    owner: "thread-waiting",
    status: "waiting_input",
    question: "请输入答案",
  });
  await db.put(owner, "tasks", task);

  // 用同一 threadId 创建新任务，应该被当作回答
  const result = await service.createTask(owner, {
    prompt: "这是我的回答",
    threadId: "thread-waiting",
  });

  assert.equal(result.merged, true);
  assert.equal(result.id, "waiting-task");
  assert.equal(result.status, "queued"); // answer 会把状态改为 queued
  assert.equal(result.state.answer, "这是我的回答");

  // 应该有一条合并事件
  const events = await db.list(owner, "run-events");
  const mergeEvent = events.find((e) => e.kind === "status" && e.title === "用户追加输入");
  assert.ok(mergeEvent, "应该有用户追加输入事件");
});

test("同 threadId 但已有任务在 terminal 状态：正常新建", async () => {
  const owner = "test-owner-3";

  // 创建一个 succeeded 状态的任务
  const oldTask = makeTask({
    id: "old-task",
    threadId: "thread-terminal",
    owner: "thread-terminal",
    status: "succeeded",
  });
  await db.put(owner, "tasks", oldTask);

  // 同一 threadId 创建新任务，应该新建
  const result = await service.createTask(owner, {
    prompt: "新任务",
    threadId: "thread-terminal",
  });

  assert.equal(result.merged, false);
  assert.notEqual(result.id, "old-task");
  assert.equal(result.prompt, "新任务");

  // 数据库里应该有两个任务
  const tasks = await db.list<AgentTask>(owner, "tasks");
  assert.equal(tasks.length, 2);
});

test("不同 threadId：互不影响，各自独立", async () => {
  const owner = "test-owner-4";

  // 创建第一个线程的任务
  const task1 = await service.createTask(owner, {
    prompt: "线程 A 的任务",
    threadId: "thread-A",
  });

  // 创建第二个线程的任务
  const task2 = await service.createTask(owner, {
    prompt: "线程 B 的任务",
    threadId: "thread-B",
  });

  assert.equal(task1.merged, false);
  assert.equal(task2.merged, false);
  assert.notEqual(task1.id, task2.id);
  assert.equal(task1.threadId, "thread-A");
  assert.equal(task2.threadId, "thread-B");

  // 再次向线程 A 派任务
  const task1Again = await service.createTask(owner, {
    prompt: "线程 A 的追加",
    threadId: "thread-A",
  });

  assert.equal(task1Again.merged, true);
  assert.equal(task1Again.id, task1.id);
  assert.ok(task1Again.prompt.includes("线程 A 的任务"));
  assert.ok(task1Again.prompt.includes("线程 A 的追加"));

  // 线程 B 不受影响
  const tasks = await db.list<AgentTask>(owner, "tasks");
  assert.equal(tasks.length, 2); // 只有两个任务
});

test("worker 不能同时领取同一 threadId 的两个任务", async () => {
  // 使用独立的数据库避免其他测试的任务干扰
  const testDir = await mkdtemp(join(tmpdir(), "openmuse-worker-test-"));
  const testDb = await createStore({ dataDir: join(testDir, "db") });
  try {
    const owner = "test-owner";

    // 创建两个同一 threadId 的 queued 任务（模拟并发创建场景）
    await testDb.put(owner, "tasks", makeTask({
      id: "task-1",
      threadId: "thread-worker",
      owner: "thread-worker",
      status: "queued",
    }));
    await testDb.put(owner, "tasks", makeTask({
      id: "task-2",
      threadId: "thread-worker",
      owner: "thread-worker",
      status: "queued",
    }));

    let runCount = 0;
    const handle = async () => {
      runCount++;
      return { status: "succeeded" as const, result: "done" };
    };

    const { TaskWorker } = await import("../apps/server/src/engine/worker.ts");
    const worker = new TaskWorker(testDb, handle);
    await worker.tick();

    // 只能跑一个任务
    assert.equal(runCount, 1);

    const tasks = await testDb.list<AgentTask>(owner, "tasks");
    const runningTasks = tasks.filter(t => t.status === "succeeded" || t.status === "running");
    assert.equal(runningTasks.length, 1);
  } finally {
    await testDb.close();
    await rm(testDir, { recursive: true, force: true });
  }
});

test("无 threadId 的任务：不受 ownership 限制", async () => {
  const owner = "test-owner-6";

  // 创建两个无 threadId 的任务
  const task1 = await service.createTask(owner, {
    prompt: "无线程任务 1",
  });

  const task2 = await service.createTask(owner, {
    prompt: "无线程任务 2",
  });

  assert.equal(task1.merged, false);
  assert.equal(task2.merged, false);
  assert.notEqual(task1.id, task2.id);
  assert.equal(task1.threadId, undefined);
  assert.equal(task2.threadId, undefined);

  // 两个任务都应该存在
  const tasks = await db.list<AgentTask>(owner, "tasks");
  assert.equal(tasks.length, 2);
});
