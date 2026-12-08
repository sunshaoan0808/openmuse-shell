import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  activitySummaryLine,
  familyOf,
  foldActivity,
  stepsOfCurrentRun,
  toolActionLabel,
} from "../packages/domain/src/activity.ts";

test("连续的同类步骤合成一个任务（这是与 Muse 对齐的核心规则）", () => {
  const activity = foldActivity({
    steps: [{ name: "search_web" }, { name: "read_pages" }, { name: "read_pages" }],
    running: false,
  });
  assert.equal(activity.tasks.length, 1, "查网页的三步应该是一个任务");
  assert.equal(activity.tasks[0]?.title, "查网页");
  assert.equal(activity.tasks[0]?.count, 3);
  assert.equal(activity.tasks[0]?.subtitle, "查网页 ×3");
});

test("换类目才开新任务，且上一个任务自动收尾", () => {
  const activity = foldActivity({
    steps: [{ name: "search_web" }, { name: "write_computer_file" }, { name: "git_commit" }],
    running: false,
  });
  assert.deepEqual(
    activity.tasks.map((task) => [task.title, task.isDone]),
    [
      ["查网页", true],
      ["在电脑上干活", true],
      ["提交代码", true],
    ],
  );
});

test("还在跑时只有最后一个任务未完成（状态只有两态，不掺工具的 loading）", () => {
  const activity = foldActivity({
    steps: [{ name: "search_web" }, { name: "save_artifact" }],
    running: true,
  });
  assert.equal(activity.status, "ACTIVE");
  assert.deepEqual(
    activity.tasks.map((task) => task.isDone),
    [true, false],
  );
  // 跑完了就全部收尾
  const done = foldActivity({
    steps: [{ name: "search_web" }, { name: "save_artifact" }],
    running: false,
  });
  assert.equal(done.status, "COMPLETED");
  assert.deepEqual(
    done.tasks.map((task) => task.isDone),
    [true, true],
  );
});

test("没登记过的工具各自成一类，不糊在一起", () => {
  const activity = foldActivity({
    steps: [{ name: "some_new_tool" }, { name: "another_new_tool" }, { name: "some_new_tool" }],
    running: false,
    labelFor: (name) => `使用 ${name}`,
  });
  assert.deepEqual(
    activity.tasks.map((task) => task.title),
    ["使用 some_new_tool", "使用 another_new_tool", "使用 some_new_tool"],
  );
});

test("一次跑动 = 最后一条用户消息之后的所有步骤", () => {
  const steps = stepsOfCurrentRun([
    { role: "user" },
    { role: "assistant", toolCalls: [{ name: "search_web" }] },
    { role: "user" },
    { role: "assistant", toolCalls: [{ name: "save_artifact" }, { name: "git_commit" }] },
  ]);
  assert.deepEqual(
    steps.map((step) => step.name),
    ["save_artifact", "git_commit"],
    "只算最后一轮提问之后的步骤",
  );
});

test("用时只在给了起止时间时才算", () => {
  assert.equal(
    foldActivity({ steps: [{ name: "search_web" }], running: true }).durationMs,
    undefined,
  );
  assert.equal(
    foldActivity({
      steps: [{ name: "search_web" }],
      running: false,
      startedAtMs: 1000,
      endedAtMs: 4500,
    }).durationMs,
    3500,
  );
  // 时钟回拨也不该出现负数
  assert.equal(
    foldActivity({ steps: [], running: false, startedAtMs: 5000, endedAtMs: 4000 }).durationMs,
    0,
  );
});

test("空跑动是合法的：没有任务、状态仍然明确", () => {
  const activity = foldActivity({ steps: [], running: true });
  assert.equal(activity.tasks.length, 0);
  assert.equal(activity.status, "ACTIVE");
});

test("工具名的两种形状都要认（App 用的是 {function:{name}}，踩过一次真坑）", () => {
  const steps = stepsOfCurrentRun([
    { role: "user" },
    {
      role: "assistant",
      toolCalls: [
        { function: { name: "search_web", arguments: "{}" } },
        { name: "read_pages" },
        { function: {} },
        {},
      ],
    },
  ]);
  assert.deepEqual(
    steps.map((step) => step.name),
    ["search_web", "read_pages"],
    "两种形状都认，取不到名字的跳过而不是塞一个 undefined",
  );
});

test("服务端每个真实工具名都要落到中文类目上（不许把英文工具名直接摆到界面）", () => {
  const sources = [
    "apps/server/src/engine/chat-tools.ts",
    "apps/server/src/engine/tool-kit.ts",
    "apps/server/src/computer-tools.ts",
    "apps/server/src/jev/tools.ts",
  ];
  const names = new Set<string>();
  for (const file of sources) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/name: "([a-z][a-z_]*)"/g)) names.add(match[1] as string);
  }
  assert.ok(names.size >= 15, `只抓到 ${names.size} 个工具名，说明抓取方式坏了`);
  const unmapped = [...names].filter((name) => familyOf(name).title === name);
  assert.deepEqual(
    unmapped,
    [],
    `这些工具还没登记中文类目（界面会直接显示英文名）: ${unmapped.join(", ")}`,
  );
});

test("每个任务要记住自己下面按顺序发生的步骤（点开任务才能看它做了什么）", () => {
  const activity = foldActivity({
    steps: [
      { name: "search_web" },
      { name: "read_pages" },
      { name: "read_pages" },
      { name: "save_document" },
    ],
    running: false,
  });
  assert.deepEqual(
    activity.tasks.map((task) => task.steps),
    [["search_web", "read_pages", "read_pages"], ["save_document"]],
  );
});

test("每个真实工具名都要有中文动作短语（点开任务后逐条列的就是它）", () => {
  const sources = [
    "apps/server/src/engine/chat-tools.ts",
    "apps/server/src/engine/tool-kit.ts",
    "apps/server/src/computer-tools.ts",
    "apps/server/src/jev/tools.ts",
  ];
  const names = new Set<string>();
  for (const file of sources) {
    for (const match of readFileSync(file, "utf8").matchAll(/name: "([a-z][a-z_]*)"/g)) {
      names.add(match[1] as string);
    }
  }
  assert.ok(names.size >= 15);
  const bad = [...names].filter((name) => /^[a-z_]+$/.test(toolActionLabel(name)));
  assert.deepEqual(bad, [], `这些工具的动作短语还是英文: ${bad.join(", ")}`);
});

test("最后一条用户消息之后没步骤时，退回最近一次真有步骤的跑动（否则刷新后卡片会莫名消失）", () => {
  const steps = stepsOfCurrentRun([
    { role: "user" },
    { role: "assistant", toolCalls: [{ function: { name: "search_web" } }] },
    { role: "assistant", toolCalls: [{ function: { name: "read_pages" } }] },
    { role: "user" }, // 发出去了但这一轮被中断，后面什么都没有
  ]);
  assert.deepEqual(
    steps.map((step) => step.name),
    ["read_pages"],
    "退回的是最近一次真有步骤的那段（不是整条历史拼起来）",
  );
  // 真的什么都没跑过，仍然是空的
  assert.deepEqual(stepsOfCurrentRun([{ role: "user" }]), []);
});

test("任务行摘要：重复合成 ×N，末尾跟用时", () => {
  assert.equal(
    activitySummaryLine({
      tasks: [
        { title: "向你提问", count: 1 },
        { title: "交付结果", count: 4 },
      ],
      durationMs: 546_000,
    }),
    "向你提问 · 交付结果 ×4 · 9 分 6 秒",
  );
  assert.equal(activitySummaryLine({ tasks: [{ title: "读工作区", count: 3 }] }), "读工作区 ×3");
});

// 2026-12-08 现场：一次「西安天气」跑动里 search_web 成功、browse_web 返回 {error}，
// 卡片却显示「这次做完了 · 1 个任务 · 完成 1」。失败必须能从工具结果里读出来。
test("工具结果里的 error 会把这一步标成失败", () => {
  const messages = [
    { role: "user", content: "西安的天气怎么样？" },
    {
      role: "assistant",
      toolCalls: [
        { id: "call-ok", type: "function", function: { name: "search_web", arguments: "{}" } },
        { id: "call-bad", type: "function", function: { name: "browse_web", arguments: "{}" } },
      ],
    },
    { role: "tool", toolCallId: "call-ok", content: '{"results":[]}' },
    { role: "tool", toolCallId: "call-bad", content: '{"error":"The page could not be loaded"}' },
  ];
  const steps = stepsOfCurrentRun(messages);
  assert.deepEqual(
    steps.map((step) => [step.name, step.ok]),
    [
      ["search_web", true],
      ["browse_web", false],
    ],
  );
});

test("有失败步骤时，那个任务不算完成", () => {
  const activity = foldActivity({
    steps: [
      { name: "search_web", ok: true },
      { name: "browse_web", ok: false },
    ],
    running: false,
  });
  // search_web 与 browse_web 属于不同类目 → 两行；失败的是第二行
  assert.equal(activity.tasks.length, 2);
  assert.equal(activity.tasks[0]?.isDone, true);
  assert.equal(activity.tasks[1]?.isDone, false);
});
