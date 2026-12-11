/**
 * 父子任务（照 OPC 的 children 收口语义）：
 * - 子任务只能有一层，孙任务必须被拒；
 * - 子任务不进顶层快照（父那条线负责收口）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";

let app: Awaited<ReturnType<typeof createApp>>["app"];
let token = "";
let directory = "";
const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openmuse-children-"));
  const db: Store = await createStore();
  const config: Config = {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  };
  ({ app } = await createApp(db, config));
  token = (
    await (
      await app.request("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      })
    ).json()
  ).token;
});

after(async () => {
  await rm(directory, { recursive: true, force: true });
});

const createTask = async (body: Record<string, unknown>) =>
  app.request("/api/agent/tasks", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ kind: "agent", input: {}, ...body }),
  });

test("子任务挂在父下面，且不进顶层快照", async () => {
  const parent = await (await createTask({ title: "父", prompt: "父任务" })).json();
  const child = await (
    await createTask({ title: "子", prompt: "子任务", parentId: parent.id })
  ).json();
  assert.equal(child.parentId, parent.id);

  const snapshot = await (await app.request("/api/agent", { headers: headers() })).json();
  const ids = (snapshot.tasks as { id: string; parentId?: string }[]).map((task) => task.id);
  assert.ok(ids.includes(parent.id), "父应该在顶层清单里");
  assert.ok(!ids.includes(child.id), "子不应该出现在顶层清单里");
});

test("孙任务被拒", async () => {
  const parent = await (await createTask({ title: "父2", prompt: "父任务" })).json();
  const child = await (
    await createTask({ title: "子2", prompt: "子任务", parentId: parent.id })
  ).json();
  const response = await createTask({ title: "孙", prompt: "孙任务", parentId: child.id });
  assert.equal(response.status, 409);
});
