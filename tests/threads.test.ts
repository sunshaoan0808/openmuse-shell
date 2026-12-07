import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { STORY_ZONE_NAMES, zoneInstructions, zonesForNames } from "../packages/domain/src/story-zones.ts";
import {
  mainThreadId,
  mergeThread,
  resolveStoryMode,
  type SavedThread,
  threadIdFromRequest,
  titleFromMessages,
} from "../apps/server/src/threads.ts";

let db: Store, app: Awaited<ReturnType<typeof createApp>>["app"], token: string, directory: string;
const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
const listThreads = async (): Promise<SavedThread[]> =>
  (await (await app.request("/api/threads", { headers: headers() })).json()).threads;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openmuse-threads-"));
  db = await createStore();
  // 不带 intelligenceApiKey：走本地会话模式（App 里也会因此拿到 richThreads=false）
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
  await db.close();
  await rm(directory, { recursive: true, force: true });
});

test("会话列表自带主会话，且能力上报不再谎称云富线程", async () => {
  const workspace = await (await app.request("/api/workspace", { headers: headers() })).json();
  assert.equal(workspace.runtime.richThreads, false, "没有 Intelligence 就不能说支持云富线程");
  assert.equal(workspace.runtime.savedThreads, true, "本地已保存会话应当是开着的");
  const threads = await listThreads();
  assert.equal(threads.length, 1);
  assert.equal(threads[0].id, "local-main");
  assert.equal(threads[0].name, "新会话");
});

test("新建会话：改名、归档、恢复、删除都落在自己库里", async () => {
  const id = "11111111-2222-4333-8444-555555555555";
  const renamed = await app.request(`/api/threads/${id}`, {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ name: "东京行程" }),
  });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).thread.name, "东京行程");

  await app.request(`/api/threads/${id}/archive`, { method: "POST", headers: headers() });
  let saved = (await listThreads()).find((thread) => thread.id === id);
  assert.equal(saved?.archived, true);

  await app.request(`/api/threads/${id}/unarchive`, { method: "POST", headers: headers() });
  saved = (await listThreads()).find((thread) => thread.id === id);
  assert.equal(saved?.archived, false);

  const removed = await app.request(`/api/threads/${id}`, { method: "DELETE", headers: headers() });
  assert.equal(removed.status, 200);
  assert.equal(
    (await listThreads()).some((thread) => thread.id === id),
    false,
  );
});

test("主会话不允许删除", async () => {
  const response = await app.request("/api/threads/local-main", {
    method: "DELETE",
    headers: headers(),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /主会话/);
});

test("每条会话各存各的历史，主会话沿用老记录不丢历史", async () => {
  const side = "99999999-8888-4777-8666-555555555555";
  const message = {
    id: "m-1",
    role: "user",
    content: "帮我看一下水族馆的票",
  };
  await app.request(`/api/conversation?threadId=${side}`, {
    method: "PUT",
    headers: headers(),
    body: JSON.stringify({ messages: [message] }),
  });
  const sideHistory = await (
    await app.request(`/api/conversation?threadId=${side}`, { headers: headers() })
  ).json();
  assert.equal(sideHistory.messages.length, 1);
  assert.equal(sideHistory.messages[0].content, "帮我看一下水族馆的票");
  // 会话名自动来自第一条用户消息
  const saved = (await listThreads()).find((thread) => thread.id === side);
  assert.equal(saved?.name, "帮我看一下水族馆的票");
  assert.equal(saved?.messageCount, 1);

  // 另一条会话读到的必须是空的
  const other = await (
    await app.request("/api/conversation?threadId=other-thread", { headers: headers() })
  ).json();
  assert.deepEqual(other.messages, []);

  // 不带 threadId（老 App 行为）与主会话是同一条记录
  await app.request("/api/conversation", {
    method: "PUT",
    headers: headers(),
    body: JSON.stringify({ messages: [{ id: "m-2", role: "user", content: "主线消息" }] }),
  });
  const main = await (
    await app.request("/api/conversation?threadId=local-main", { headers: headers() })
  ).json();
  assert.equal(main.messages[0].content, "主线消息");
});

test("改名不会被自动标题覆盖，未命名才会自动起名", () => {
  const now = "2026-09-30T00:00:00.000Z";
  const named = mergeThread(
    {
      id: "t",
      name: "我的会话",
      archived: false,
      agentId: "default",
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
    },
    "t",
    { now, autoTitle: "别覆盖我" },
  );
  assert.equal(named.name, "我的会话");
  const fresh = mergeThread(undefined, "t2", { now, autoTitle: "东京行程" });
  assert.equal(fresh.name, "东京行程");
  assert.equal(fresh.archived, false);
  assert.equal(fresh.messageCount, 0);
});

test("标题从第一条用户文本里取，压平空白并截断", () => {
  assert.equal(
    titleFromMessages([
      { role: "assistant", content: "你好" },
      { role: "user", content: [{ text: "  周末去  东京  " }] },
    ]),
    "周末去 东京",
  );
  assert.equal(titleFromMessages("不是数组"), undefined);
  const long = titleFromMessages([{ role: "user", content: "东".repeat(80) }], 10);
  assert.equal(long?.length, 11);
  assert.ok(long?.endsWith("…"));
});

// ── 剧本模式按会话走 ──────────────────────────────────────────────
// 关键点：它是会话属性，不是全局开关。同一台运行时上一条会话写剧本、
// 另一条跑 agent 必须互不干扰，所以这里既测读写，也测「不传就不变」。

test("剧本模式能按会话打开，且不影响其它会话", async () => {
  const main = (await listThreads()).find((t) => t.id === mainThreadId);
  assert.equal(main?.storyMode, undefined, "主会话默认不是剧本模式");

  const opened = await app.request("/api/threads/story-one", {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ storyMode: true }),
  });
  assert.equal(opened.status, 200);
  assert.equal((await opened.json()).thread.storyMode, true);

  const all = await listThreads();
  assert.equal(all.find((t) => t.id === "story-one")?.storyMode, true);
  assert.equal(
    all.find((t) => t.id === mainThreadId)?.storyMode,
    undefined,
    "打开一条会话不应把别的会话也变成剧本模式",
  );
});

test("剧本模式能关回去", async () => {
  await app.request("/api/threads/story-two", {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ storyMode: true }),
  });
  const off = await app.request("/api/threads/story-two", {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ storyMode: false }),
  });
  assert.equal((await off.json()).thread.storyMode, false);
});

test("只改名字不会把剧本模式冲掉", async () => {
  // mergeThread 里 storyMode 与 archived 同语义：不传就沿用旧值。
  // 这条防的是「改名顺手把开关清了」——那种 bug 只在用户重命名时才暴露。
  await app.request("/api/threads/story-three", {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ storyMode: true }),
  });
  const renamed = await app.request("/api/threads/story-three", {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ name: "第三章" }),
  });
  const thread = (await renamed.json()).thread;
  assert.equal(thread.name, "第三章");
  assert.equal(thread.storyMode, true);
});

test("storyMode 必须是布尔，字符串会被拒", async () => {
  const bad = await app.request("/api/threads/story-bad", {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ storyMode: "yes" }),
  });
  // Hono 的 Zod 校验失败给 422（不是 400）：断言按框架真实行为写。
  assert.equal(bad.status, 422);
});

// ── threadId 提取：mastra 路径靠它才认得会话 ──────────────────────
// 真实跑局暴露过一次：官方多路由模式把 threadId 放在 body 里，
// 只解析 URL 会让会话级剧本模式在 mastra 引擎上静默失效。

test("threadId 从 body 里取（官方多路由模式）", async () => {
  const request = new Request("http://x/api/copilotkit/agent/default/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: "t-body", runId: "r", messages: [] }),
  });
  assert.equal(await threadIdFromRequest(request), "t-body");
});

test("threadId 从 query 里取", async () => {
  const request = new Request("http://x/api/copilotkit/agent/default/run?threadId=t-query");
  assert.equal(await threadIdFromRequest(request), "t-query");
});

test("threadId 从路径里取", async () => {
  const request = new Request("http://x/api/copilotkit/threads/t-path/run");
  assert.equal(await threadIdFromRequest(request), "t-path");
});

test("取不到 threadId 时返回 undefined，而不是编一个", async () => {
  const request = new Request("http://x/api/copilotkit/agent/default/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ runId: "r" }),
  });
  assert.equal(await threadIdFromRequest(request), undefined);
});

test("body 不是 JSON 也不抛错", async () => {
  const request = new Request("http://x/api/copilotkit/agent/default/run", {
    method: "POST",
    body: "not json",
  });
  assert.equal(await threadIdFromRequest(request), undefined);
});

test("提取 threadId 之后 body 仍可被运行时读取（必须是 clone，不是消费）", async () => {
  const payload = { threadId: "t-clone", runId: "r", messages: [{ role: "user" }] };
  const request = new Request("http://x/api/copilotkit/agent/default/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(await threadIdFromRequest(request), "t-clone");
  assert.deepEqual(await request.json(), payload);
});

test("会话没设过 storyMode 时跟随全局，设过就压过全局", async () => {
  const store = {
    async get<T>(_owner: string, _kind: string, id: string): Promise<T | null> {
      return (id === "set-on" ? { storyMode: true } : id === "set-off" ? { storyMode: false } : null) as T | null;
    },
  };
  assert.equal(await resolveStoryMode(store, "o", "set-on", false), true);
  assert.equal(await resolveStoryMode(store, "o", "set-off", true), false);
  assert.equal(await resolveStoryMode(store, "o", "unset", true), true);
  assert.equal(await resolveStoryMode(store, "o", "unset", false), false);
  assert.equal(await resolveStoryMode(store, "o", undefined, true), true);
});

// ── 防回归：mastra 路径必须按会话判定，不能读全局 ────────────────
// 这个 bug 单测抓不到（agents 工厂要先由运行时调用），线上跑真局才发现：
// agent.ts 里写死 config.storyMode，会话开关拨了等于没拨。
// tsc 也不会报 —— resolveStoryMode 只 import 不调用是合法的。
// 所以这里直接读源码断言调用形状，属于「宁可丑也要拦住」的那类守卫。
test("agent.ts 的剧本模式必须来自会话，而不是全局开关", () => {
  const source = readFileSync(
    new URL("../apps/server/src/agent.ts", import.meta.url),
    "utf8",
  );
  // 开关与「客户端能渲染哪些分区」必须来自同一条会话记录（resolveStoryConfig），
  // 或至少是按会话解析的 storyMode —— 两者都算合格，读全局一律不合格。
  assert.match(
    source,
    /resolveStoryConfig\(|resolveStoryMode\(/,
    "必须按会话解析剧本配置",
  );
  assert.match(
    source,
    /loadAssistantContext\([^)]*\{\s*storyMode[\s,}]/,
    "必须传会话解析出的 storyMode",
  );
  assert.equal(
    /\{\s*storyMode:\s*config\.storyMode\s*\}/.test(source),
    false,
    "不得把全局 config.storyMode 直接传给 loadAssistantContext",
  );
});

// ── P2 能力协商：客户端只声明两个分区，服务端只下发两个 ──────────────
// 目的不是省字，是让「服务端加了新分区」不会把旧客户端搞成显示乱码：
// 旧客户端不声明，就收不到它渲染不了的那部分。

test("客户端上报两个分区时，会话上只记这两个", async () => {
  const r = await app.request("/api/threads/zones-two", {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ storyMode: true, zones: ["narrative", "actions"] }),
  });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).thread.zones, ["narrative", "actions"]);
});

test("未上报分区时不写 zones（服务端据此按全量下发）", async () => {
  const r = await app.request("/api/threads/zones-none", {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ storyMode: true }),
  });
  assert.equal((await r.json()).thread.zones, undefined);
});

test("非法分区名被拒（422），不能把垃圾写进能力表", async () => {
  const r = await app.request("/api/threads/zones-bad", {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ storyMode: true, zones: ["narrative", "garbage"] }),
  });
  assert.equal(r.status, 422);
});

test("只改名字不会把上报的能力冲掉", async () => {
  await app.request("/api/threads/zones-keep", {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ zones: ["status", "actions"] }),
  });
  const renamed = await app.request("/api/threads/zones-keep", {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ name: "带能力" }),
  });
  const thread = (await renamed.json()).thread;
  assert.equal(thread.name, "带能力");
  assert.deepEqual(thread.zones, ["status", "actions"]);
});

test("zonesForNames：交集、全量、空能力、未知名", async () => {
  // 两个 → 只留两个，顺序按默认分区表
  assert.deepEqual(
    zonesForNames(["actions", "narrative"]).map((z) => z.zone),
    ["narrative", "actions"],
  );
  // undefined / 空数组 → 全量（旧客户端不传，行为与改造前一致）
  assert.equal(zonesForNames(undefined).length, STORY_ZONE_NAMES.length);
  assert.equal(zonesForNames([]).length, STORY_ZONE_NAMES.length);
  // 一个都不认识 → 空数组（调用方据此判定不进分区模式）
  assert.deepEqual(zonesForNames(["nope"]), []);
  // 重复与空白不影响
  assert.deepEqual(
    zonesForNames([" narrative ", "narrative"]).map((z) => z.zone),
    ["narrative"],
  );
});

test("只声明两个分区时，下发的指令里只有那两个（P2 验收条件）", () => {
  const specs = zonesForNames(["narrative", "actions"]);
  const text = zoneInstructions(specs);
  assert.match(text, /<narrative>/, "声明了就应该有");
  assert.match(text, /<actions>/, "声明了就应该有");
  assert.doesNotMatch(text, /<status>/, "没声明就不该下发");
  assert.doesNotMatch(text, /<thoughts>/, "没声明就不该下发");
});

test("客户端声明了零个可识别分区时，不产生任何分区指令", () => {
  // 正常路径上 PATCH 的 enum 会挡掉非法名；这里是防御性行为：
  // 万一能力表与分区表错配，宁可不进分区模式，也不下发渲染不了的分区。
  const specs = zonesForNames(["unknown_only"]);
  assert.deepEqual(specs, []);
  assert.equal(zoneInstructions(specs).trim(), "");
});
