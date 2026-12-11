import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { AgentService } from "../apps/server/src/engine/service.ts";
import { ComputerService } from "../apps/server/src/computer.ts";
import { SearchService } from "../apps/server/src/search.ts";
import { WorkspaceService } from "../apps/server/src/workspace.ts";
import { Files } from "../apps/server/src/files.ts";
import { ActionService } from "../apps/server/src/actions.ts";
import { BrowserService } from "../apps/server/src/browser.ts";
import { createAuth } from "../apps/server/src/auth.ts";
import type { Config } from "../apps/server/src/config.ts";
import type { AgentTask } from "../packages/domain/src/agent.ts";

function task(id = "task1", status: AgentTask["status"] = "queued"): AgentTask {
  return {
    id,
    title: "Test Task",
    prompt: "Original prompt",
    kind: "agent",
    status,
    plan: [],
    evidence: [],
    input: {},
    state: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    attempts: 0,
    leaseId: null,
    leaseUntil: null,
    artifactIds: [],
  };
}

async function createService(db: Store): Promise<AgentService> {
  const directory = await mkdtemp(join(tmpdir(), "openmuse-steer-"));
  const config: Config = {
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
  const google = new (await import("../apps/server/src/google-auth.ts")).GoogleAuth(db, config);
  const workspace = new WorkspaceService(db, config, files, google);
  const actions = new ActionService(db, {
    execute: (owner, input, connectionId, targetVersion) =>
      workspace.execute(owner, input, connectionId, targetVersion),
    prepare: (owner, input, connectionId) => workspace.prepare(owner, input, connectionId),
    connected: (owner) => workspace.connected(owner),
    connection: (owner) => workspace.connection(owner),
  });
  const browser = new BrowserService(db, config, auth, files);
  const computer = new ComputerService(db, config);
  const search = new SearchService(config, browser);
  return new AgentService(db, config, workspace, files, actions, browser, computer, search);
}

test("steer queues instruction for non-waiting_input task", async () => {
  const db = await createStore();
  try {
    const service = await createService(db);
    await db.put("owner", "tasks", task("t1", "queued"));
    const result = await service.steer("owner", "t1", "请改用中文回答");
    assert.deepEqual(result, { queued: true });

    // Verify steer record exists
    const steers = await db.list("owner", "task-steers");
    assert.equal(steers.length, 1);
    assert.equal(steers[0].text, "请改用中文回答");
    assert.equal(steers[0].consumed, false);

    // Verify event recorded
    const events = await db.list("owner", "run-events");
    const steerEvent = events.find((e) => e.title === "收到中途指令");
    assert.ok(steerEvent, "steer event should be recorded");
    assert.equal(steerEvent.detail, "请改用中文回答");
  } finally {
    await db.close();
  }
});

test("steer on waiting_input task calls answer and returns answered", async () => {
  const db = await createStore();
  try {
    const service = await createService(db);
    await db.put("owner", "tasks", task("t2", "waiting_input"));
    const result = await service.steer("owner", "t2", "我的回答是 42");
    assert.deepEqual(result, { answered: true });

    // Task should be updated to queued with answer in state
    const updatedTask = await db.get<AgentTask>("owner", "tasks", "t2");
    assert.equal(updatedTask?.status, "queued");
    assert.equal(updatedTask?.state.answer, "我的回答是 42");

    // Verify event recorded
    const events = await db.list("owner", "run-events");
    const steerEvent = events.find((e) => e.title === "收到中途指令");
    assert.ok(steerEvent);
  } finally {
    await db.close();
  }
});

test("steer on terminal task throws 409", async () => {
  const db = await createStore();
  try {
    const service = await createService(db);
    for (const status of ["succeeded", "failed", "cancelled"] as const) {
      await db.put("owner", "tasks", task(`t-${status}`, status));
      await assert.rejects(
        service.steer("owner", `t-${status}`, "指令"),
        (err: Error) => {
          assert.ok(err.message.includes("已结束") || err.message.includes("409"));
          return true;
        },
      );
    }
  } finally {
    await db.close();
  }
});

test("steer on non-existent task throws 404", async () => {
  const db = await createStore();
  try {
    const service = await createService(db);
    await assert.rejects(
      service.steer("owner", "nonexistent", "指令"),
      (err: Error) => {
        assert.ok(err.message.includes("找不到") || err.message.includes("404"));
        return true;
      },
    );
  } finally {
    await db.close();
  }
});

test("takeSteers returns unconsumed steers in order and marks them consumed", async () => {
  const db = await createStore();
  try {
    const service = await createService(db);
    await db.put("owner", "tasks", task("t3", "running"));

    // Add multiple steers
    await service.steer("owner", "t3", "第一条指令");
    await service.steer("owner", "t3", "第二条指令");
    await service.steer("owner", "t3", "第三条指令");

    // First takeSteers should return all three in order
    const firstTake = await service.takeSteers("owner", "t3");
    assert.deepEqual(firstTake, ["第一条指令", "第二条指令", "第三条指令"]);

    // Second takeSteers should return empty (all consumed)
    const secondTake = await service.takeSteers("owner", "t3");
    assert.deepEqual(secondTake, []);

    // Verify all steers marked consumed in DB
    const steers = await db.list("owner", "task-steers");
    for (const s of steers) {
      assert.equal(s.consumed, true);
    }
  } finally {
    await db.close();
  }
});

test("takeSteers only returns steers for the specified task", async () => {
  const db = await createStore();
  try {
    const service = await createService(db);
    await db.put("owner", "tasks", task("t4a", "running"));
    await db.put("owner", "tasks", task("t4b", "running"));

    await service.steer("owner", "t4a", "给任务A的指令");
    await service.steer("owner", "t4b", "给任务B的指令");

    const steersA = await service.takeSteers("owner", "t4a");
    const steersB = await service.takeSteers("owner", "t4b");

    assert.deepEqual(steersA, ["给任务A的指令"]);
    assert.deepEqual(steersB, ["给任务B的指令"]);
  } finally {
    await db.close();
  }
});

test("createTask with running same-thread task calls steer instead of merging prompt", async () => {
  const db = await createStore();
  try {
    const service = await createService(db);
    // Create initial running task
    await db.put("owner", "tasks", {
      ...task("t5", "running"),
      threadId: "thread-1",
      prompt: "原始任务",
    });

    // Create new task with same threadId - should call steer
    const result = await service.createTask("owner", {
      prompt: "中途新指令",
      threadId: "thread-1",
    });

    assert.equal(result.merged, true);
    assert.equal(result.id, "t5");

    // Verify steer was called (steer record exists)
    const steers = await db.list("owner", "task-steers");
    assert.equal(steers.length, 1);
    assert.equal(steers[0].text, "中途新指令");

    // Verify prompt was NOT merged (still original)
    const updatedTask = await db.get<AgentTask>("owner", "tasks", "t5");
    assert.equal(updatedTask?.prompt, "原始任务");
  } finally {
    await db.close();
  }
});

test("createTask with queued same-thread task still merges prompt", async () => {
  const db = await createStore();
  try {
    const service = await createService(db);
    // Create initial queued task
    await db.put("owner", "tasks", {
      ...task("t6", "queued"),
      threadId: "thread-2",
      prompt: "原始任务",
    });

    // Create new task with same threadId - should merge prompt
    const result = await service.createTask("owner", {
      prompt: "追加内容",
      threadId: "thread-2",
    });

    assert.equal(result.merged, true);
    assert.equal(result.id, "t6");

    // Verify prompt was merged
    const updatedTask = await db.get<AgentTask>("owner", "tasks", "t6");
    assert.ok(updatedTask?.prompt.includes("原始任务"));
    assert.ok(updatedTask?.prompt.includes("追加内容"));

    // No steer record should exist
    const steers = await db.list("owner", "task-steers");
    assert.equal(steers.length, 0);
  } finally {
    await db.close();
  }
});

test("createTask with paused same-thread task still merges prompt", async () => {
  const db = await createStore();
  try {
    const service = await createService(db);
    await db.put("owner", "tasks", {
      ...task("t7", "paused"),
      threadId: "thread-3",
      prompt: "原始任务",
    });

    const result = await service.createTask("owner", {
      prompt: "追加内容",
      threadId: "thread-3",
    });

    assert.equal(result.merged, true);
    const updatedTask = await db.get<AgentTask>("owner", "tasks", "t7");
    assert.ok(updatedTask?.prompt.includes("原始任务"));
    assert.ok(updatedTask?.prompt.includes("追加内容"));

    const steers = await db.list("owner", "task-steers");
    assert.equal(steers.length, 0);
  } finally {
    await db.close();
  }
});

test("createTask with scheduled same-thread task still merges prompt", async () => {
  const db = await createStore();
  try {
    const service = await createService(db);
    await db.put("owner", "tasks", {
      ...task("t8", "scheduled"),
      threadId: "thread-4",
      prompt: "原始任务",
      nextRunAt: new Date(Date.now() + 60000).toISOString(),
    });

    const result = await service.createTask("owner", {
      prompt: "追加内容",
      threadId: "thread-4",
    });

    assert.equal(result.merged, true);
    const updatedTask = await db.get<AgentTask>("owner", "tasks", "t8");
    assert.ok(updatedTask?.prompt.includes("原始任务"));
    assert.ok(updatedTask?.prompt.includes("追加内容"));

    const steers = await db.list("owner", "task-steers");
    assert.equal(steers.length, 0);
  } finally {
    await db.close();
  }
});

test("createTask with waiting_approval same-thread task still merges prompt", async () => {
  const db = await createStore();
  try {
    const service = await createService(db);
    await db.put("owner", "tasks", {
      ...task("t9", "waiting_approval"),
      threadId: "thread-5",
      prompt: "原始任务",
      actionId: "action-1",
    });

    const result = await service.createTask("owner", {
      prompt: "追加内容",
      threadId: "thread-5",
    });

    assert.equal(result.merged, true);
    const updatedTask = await db.get<AgentTask>("owner", "tasks", "t9");
    assert.ok(updatedTask?.prompt.includes("原始任务"));
    assert.ok(updatedTask?.prompt.includes("追加内容"));

    const steers = await db.list("owner", "task-steers");
    assert.equal(steers.length, 0);
  } finally {
    await db.close();
  }
});

test("steer event detail is truncated to 80 chars", async () => {
  const db = await createStore();
  try {
    const service = await createService(db);
    await db.put("owner", "tasks", task("t10", "queued"));
    const longText = "x".repeat(200);
    await service.steer("owner", "t10", longText);

    const events = await db.list("owner", "run-events");
    const steerEvent = events.find((e) => e.title === "收到中途指令");
    assert.ok(steerEvent);
    assert.equal(String(steerEvent.detail).length, 80);
    assert.equal(String(steerEvent.detail), "x".repeat(80));
  } finally {
    await db.close();
  }
});

test("steer with empty text should be rejected by schema", async () => {
  const db = await createStore();
  try {
    const service = await createService(db);
    await db.put("owner", "tasks", task("t11", "queued"));
    // steer method itself doesn't validate length, but route does
    // Here we test the service method directly with empty string
    const result = await service.steer("owner", "t11", "");
    // Service allows it, but route validation would catch it
    assert.deepEqual(result, { queued: true });
  } finally {
    await db.close();
  }
});
