import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import {
  type AgUiLikeEvent,
  appendMessages,
  assembleTurnMessages,
  emptyConversation,
  messagesSince,
  newTurn,
  parseSseChunk,
  turnOutcome,
} from "../apps/server/src/chat-turns.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";

let db: Store, app: Awaited<ReturnType<typeof createApp>>["app"], token: string, directory: string;
const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openmuse-turns-"));
  db = await createStore();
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

test("追加消息：发游标、按 id 幂等、重发不回退", () => {
  const now = "2026-09-30T00:00:00.000Z";
  const first = appendMessages(null, "c", [{ id: "m1", role: "user", content: "你好" }], now);
  assert.equal(first.next.seq, 1);
  assert.equal(first.added.length, 1);
  assert.equal(first.next.messages[0].seq, 1);
  // 同样的消息再送一次（至少一次投递的正常现象）：不新增、不换 seq
  const repeat = appendMessages(
    first.next,
    "c",
    [{ id: "m1", role: "user", content: "你好" }],
    now,
  );
  assert.equal(repeat.added.length, 0);
  assert.equal(repeat.next.seq, 1);
  assert.equal(repeat.next.messages.length, 1);
  // 同 id 但内容不同：以先到的为准
  const conflict = appendMessages(
    first.next,
    "c",
    [{ id: "m1", role: "user", content: "改了" }],
    now,
  );
  assert.equal(conflict.next.messages[0].content, "你好");
  const more = appendMessages(
    conflict.next,
    "c",
    [{ id: "m2", role: "assistant", content: "在" }],
    now,
  );
  assert.equal(more.next.seq, 2);
});

test("游标拉取：since 之后的消息才下发", () => {
  const now = "2026-09-30T00:00:00.000Z";
  const built = appendMessages(
    appendMessages(null, "c", [{ id: "m1", role: "user", content: "一" }], now).next,
    "c",
    [
      { id: "m2", role: "assistant", content: "二" },
      { id: "m3", role: "user", content: "三" },
    ],
    now,
  ).next;
  assert.equal(messagesSince(built, "c").messages.length, 3);
  assert.deepEqual(
    messagesSince(built, "c", 1).messages.map((message) => message.id),
    ["m2", "m3"],
  );
  assert.deepEqual(
    messagesSince(built, "c", 3).messages.map((message) => message.id),
    [],
  );
  assert.equal(messagesSince(built, "c", 1).seq, 3);
  assert.deepEqual(messagesSince(emptyConversation("c"), "c", 5).messages, []);
});

test("SSE 解析与消息拼装：正文 + 工具调用 + 工具结果", () => {
  const raw = [
    'event: message\ndata: {"type":"RUN_STARTED"}',
    'data: {"type":"TEXT_MESSAGE_START","messageId":"a1","role":"assistant"}',
    'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"a1","delta":"我先查"}',
    'data: {"type":"TOOL_CALL_START","toolCallId":"t1","toolCallName":"search_web","parentMessageId":"a1"}',
    'data: {"type":"TOOL_CALL_ARGS","toolCallId":"t1","delta":"{\\"query\\":\\"东京水族馆\\"}"}',
    'data: {"type":"TOOL_CALL_END","toolCallId":"t1"}',
    'data: {"type":"TOOL_CALL_RESULT","messageId":"r1","toolCallId":"t1","content":"{\\"results\\":[]}"}',
    'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"a1","delta":"，查到了"}',
    "data: [DONE]",
    ": 注释行",
    'data: {"type":"RUN_ERROR","message":"模型网关暂时过载"}',
  ].join("\n");
  const events = parseSseChunk(raw);
  assert.equal(events.length, 9);
  const messages = assembleTurnMessages(events, "2026-09-30T00:00:00.000Z");
  assert.equal(messages.length, 2);
  const [assistant, tool] = messages;
  assert.equal(assistant.role, "assistant");
  assert.equal(assistant.content, "我先查，查到了");
  const calls = assistant.toolCalls as {
    id: string;
    function: { name: string; arguments: string };
  }[];
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, "t1");
  assert.equal(calls[0].function.name, "search_web");
  assert.equal(calls[0].function.arguments, '{"query":"东京水族馆"}');
  assert.equal(tool.role, "tool");
  assert.equal(tool.toolCallId, "t1");
  assert.deepEqual(turnOutcome(events), { status: "failed", error: "模型网关暂时过载" });
});

test("没有正文也没有工具调用的空消息不落库", () => {
  const events: AgUiLikeEvent[] = [
    { type: "TEXT_MESSAGE_START", messageId: "a1" },
    { type: "TEXT_MESSAGE_END", messageId: "a1" },
  ];
  assert.deepEqual(assembleTurnMessages(events, "2026-09-30T00:00:00.000Z"), []);
});

// 空回合曾经被判成 succeeded（网关过载/被掐断时收一个空流），于是续跑器永远不认领它，
// 界面只显示一条空回复。这一组把「空 = 失败」钉死。
test("空回合判定：只有开始/结束事件、没有正文与工具调用 ⇒ failed", () => {
  const events: AgUiLikeEvent[] = [{ type: "RUN_STARTED" }, { type: "RUN_FINISHED" }];
  const outcome = turnOutcome(events);
  assert.equal(outcome.status, "failed");
  assert.match(String(outcome.error), /没有返回任何内容/);
});

test("空回合判定：只吐空白正文字符也算空 ⇒ failed", () => {
  const events: AgUiLikeEvent[] = [
    { type: "TEXT_MESSAGE_CONTENT", delta: "   " },
    { type: "TEXT_MESSAGE_CONTENT", delta: "\n" },
  ];
  assert.equal(turnOutcome(events).status, "failed");
});

test("空回合判定：有正文 ⇒ succeeded", () => {
  const events: AgUiLikeEvent[] = [{ type: "TEXT_MESSAGE_CONTENT", delta: "好" }];
  assert.deepEqual(turnOutcome(events), { status: "succeeded" });
});

test("空回合判定：只发起工具调用（没有正文）算失败 —— 用户屏幕上什么都没有", () => {
  const events: AgUiLikeEvent[] = [
    { type: "TOOL_CALL_START", toolCallId: "t1", toolCallName: "AGUISendStateSnapshot" },
    { type: "TOOL_CALL_ARGS", toolCallId: "t1", delta: "{}" },
  ];
  assert.deepEqual(turnOutcome(events), {
    status: "failed",
    error: "这一轮只调了工具、没有给出回答，已安排自动续跑",
  });
});

test("空回合判定：RUN_ERROR 优先于正文（哪怕已经吐了一半）", () => {
  const events: AgUiLikeEvent[] = [
    { type: "TEXT_MESSAGE_CONTENT", delta: "我先说一半" },
    { type: "RUN_ERROR", message: "上游连接被重置" },
  ];
  assert.deepEqual(turnOutcome(events), { status: "failed", error: "上游连接被重置" });
});

test("服务端接口：追加是幂等的，且能按游标只取增量", async () => {
  const threadId = "dddd4444-eeee-4fff-8000-111122223333";
  const first = await (
    await app.request(`/api/conversation?threadId=${threadId}`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        messages: [
          { id: "u1", role: "user", content: "东京水族馆门票多少钱" },
          { id: "u1", role: "user", content: "重复投递" },
        ],
      }),
    })
  ).json();
  assert.equal(first.seq, 1, "重复 id 只算一条");
  assert.equal(first.added, 1);

  // 模拟客户端断线后重发（at-least-once）：不新增
  const retry = await (
    await app.request(`/api/conversation?threadId=${threadId}`, {
      method: "PUT",
      headers: headers(),
      body: JSON.stringify({
        messages: [{ id: "u1", role: "user", content: "东京水族馆门票多少钱" }],
      }),
    })
  ).json();
  assert.equal(retry.added, 0);
  assert.equal(retry.seq, 1);

  // 服务端自己写入的回复（tee 那一支做的事）
  await app.request(`/api/conversation?threadId=${threadId}`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ messages: [{ id: "a1", role: "assistant", content: "大约 700 日元" }] }),
  });
  const all = await (
    await app.request(`/api/conversation?threadId=${threadId}`, { headers: headers() })
  ).json();
  assert.equal(all.messages.length, 2);
  assert.equal(all.seq, 2);

  const incremental = await (
    await app.request(`/api/conversation?threadId=${threadId}&since=1`, { headers: headers() })
  ).json();
  assert.deepEqual(
    incremental.messages.map((message: { id: string }) => message.id),
    ["a1"],
  );
  assert.equal(incremental.seq, 2);
});

test("重开 App 后能从游标处拿到断线期间的回复与轮次状态", async () => {
  const threadId = "eeee5555-ffff-4000-8111-222233334444";
  await db.put("local-user", "conversations", {
    id: threadId,
    seq: 2,
    messages: [
      { id: "q1", role: "user", content: "帮我查水族馆", seq: 1, at: "2026-09-30T00:00:00.000Z" },
      {
        id: "a1",
        role: "assistant",
        content: "水族馆在品川",
        seq: 2,
        at: "2026-09-30T00:00:05.000Z",
      },
    ],
  });
  await db.put("local-user", "turns", {
    ...newTurn("run-1", threadId, "2026-09-30T00:00:01.000Z"),
    status: "succeeded",
    finishedAt: "2026-09-30T00:00:05.000Z",
  });
  const response = await (
    await app.request(`/api/conversation?threadId=${threadId}&since=1`, { headers: headers() })
  ).json();
  assert.deepEqual(
    response.messages.map((message: { id: string }) => message.id),
    ["a1"],
    "断线期间写完的回复要在增量里",
  );
  assert.equal(response.turn.status, "succeeded");
  assert.equal(response.turn.id, "run-1");
});

test("卡住的一轮会被看门狗判为中断，不会让 App 一直等", async () => {
  const threadId = "ffff6666-0000-4111-8222-333344445555";
  await db.put("local-user", "turns", {
    ...newTurn("run-stuck", threadId, new Date(Date.now() - 6 * 60_000).toISOString()),
  });
  const response = await (
    await app.request(`/api/conversation?threadId=${threadId}`, { headers: headers() })
  ).json();
  assert.equal(response.turn.status, "interrupted");
  assert.match(response.turn.error, /太久没有结果/);
});

// 2026-12-08 现场：客户端重复投递同一轮，runner 回空流，turn 被判 failed（23ms），
// 随后自动续跑又撞上重复投递 —— 现在 runner 回 CUSTOM 标记，turn 按成功收口。
test("重复投递被丢弃时，这一轮按成功收口而不是失败", () => {
  const outcome = turnOutcome([
    { type: "CUSTOM", name: "duplicate_turn", value: { messageId: "m-1" } },
  ] as never);
  assert.equal(outcome.status, "succeeded");
});

test("真正的空流仍然判失败（别把上面那条当成万能豁免）", () => {
  const outcome = turnOutcome([] as never);
  assert.equal(outcome.status, "failed");
});

test("半句话结尾（中文长回答没标点）判失败，别当完成", () => {
  const body =
    "老板，这句我得说实话：完蛋和暂时安全一样，都是偷懒的说法。先把两件事拆开——很多人把共识风险当密码学风险。" +
    "锁会不会被撬是另一回事，能不能及时换锁才是真风险，而这件事我比密码学本身更不放心，历史上这类共识向来慢，而这次拖不起。" +
    "还有一个我不太愿意戳破的点：这类";
  const events = [{ type: "TEXT_MESSAGE_CONTENT", delta: body }] as never;
  const outcome = turnOutcome(events);
  assert.equal(outcome.status, "failed");
  assert.match(String(outcome.error), /中途断了/);
});

test("正常收尾的中文长回答仍是 succeeded", () => {
  const body = `${"这是一个完整段落，说明事情的两面以及我的判断。".repeat(8)}结论是：短期波动，长期看共识。`;
  const events = [{ type: "TEXT_MESSAGE_CONTENT", delta: body }] as never;
  assert.equal(turnOutcome(events).status, "succeeded");
});

test("turn 记录带上触发它的用户消息 id（客户端靠它对账）", () => {
  const turn = newTurn("t1", "thread", "2026-12-09T00:00:00.000Z", "user-42");
  assert.equal(turn.userMessageId, "user-42");
  assert.equal(turn.status, "running");
  // 不传就保持 undefined，老记录不受影响
  assert.equal(newTurn("t2", "thread", "2026-12-09T00:00:00.000Z").userMessageId, undefined);
});

test("同一条助手消息写两次：保留更长的那份（客户端先落的半截 vs 服务端完整版）", () => {
  const id = "conv-x";
  const base = emptyConversation(id);
  const first = appendMessages(
    base,
    id,
    [{ id: "a1", role: "assistant", content: "我是助手，简单说说：**查信息**" }],
    "2026-12-09T00:00:00.000Z",
  ).next;
  const second = appendMessages(
    first,
    id,
    [
      {
        id: "a1",
        role: "assistant",
        content: `${"我是助手，简单说说：**查信息**".padEnd(10)}\n\n- 第一条\n- 第二条\n- 第三条，完整收尾。`,
      },
    ],
    "2026-12-09T00:00:01.000Z",
  ).next;
  const stored = second.messages.find((message) => message.id === "a1");
  assert.ok(stored);
  assert.match(String(stored.content), /完整收尾/);
  // 不会多出一条重复消息
  assert.equal(second.messages.filter((message) => message.id === "a1").length, 1);
});
