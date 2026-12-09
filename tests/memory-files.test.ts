import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  claimDay,
  claimKind,
  memoryIndexBlock,
  readMemoryFile,
  rebuildMemoryFiles,
  renderDayFile,
  renderMemoryIndex,
  renderTopicFile,
  resolveMemoryPath,
} from "../apps/server/src/engine/memory-files.ts";

const seed = [
  {
    id: "a",
    text: "主显示器是 27 寸 4K，放在桌子左边",
    createdAt: "2026-12-08T13:42:09.269Z",
    kind: "fact",
    threadId: "local-main",
    sourceMessageIds: ["msg-1"],
  },
  {
    id: "b",
    text: "早上先喝一杯温水",
    createdAt: "2026-12-09T01:00:00.000Z",
    kind: "preference",
    threadId: "local-main",
  },
  {
    id: "c",
    text: "周报周五下午发",
    createdAt: "2026-12-08T02:00:00.000Z",
    kind: "决定",
    revisions: [{ text: "周报周四发", at: "2026-11-30T00:00:00Z" }],
  },
];

function store(rows: unknown[]) {
  return {
    async list<T>() {
      return rows as T[];
    },
  };
}

test("claimKind 认中英文别名，未知按事实", () => {
  assert.equal(claimKind("preference"), "preference");
  assert.equal(claimKind("偏好"), "preference");
  assert.equal(claimKind("决定"), "decision");
  assert.equal(claimKind("承诺"), "commitment");
  assert.equal(claimKind(undefined), "fact");
  assert.equal(claimKind("乱写"), "fact");
});

test("claimDay 取 UTC 日期，缺时间归到 unknown", () => {
  assert.equal(claimDay(seed[0]!), "2026-12-08");
  assert.equal(claimDay({ text: "没有时间" }), "unknown");
});

test("按天文件：一条一行，带种类与出处", () => {
  const text = renderDayFile("2026-12-08", [seed[0]!, seed[2]!]);
  assert.match(text, /^# 2026-12-08/);
  assert.match(text, /共 2 条/);
  assert.match(text, /- 主显示器是 27 寸 4K，放在桌子左边 · 事实 · 线程 local-main；消息 msg-1/);
  assert.match(text, /周报周五下午发 · 决定 · 改过 1 次/);
});

test("专题文件：按种类归档，新的在前", () => {
  const text = renderTopicFile("fact", [seed[0]!]);
  assert.match(text, /^# 事实/);
  assert.match(text, /共 1 条/);
});

test("索引只给路径与条数，不塞正文", () => {
  const index = renderMemoryIndex(seed);
  assert.equal(index.total, 3);
  assert.deepEqual(
    index.days.map((day) => day.day),
    ["2026-12-09", "2026-12-08"],
  );
  assert.match(index.text, /2026-12-08\.md — 2 条/);
  assert.match(index.text, /topics\/preferences\.md — 偏好 1 条/);
  assert.doesNotMatch(index.text, /主显示器/, "索引里不该出现条目正文");
});

test("进提示词的索引片段：有记忆才有内容，且很短", () => {
  const block = memoryIndexBlock(seed);
  assert.match(block, /【记忆档案】共 3 条/);
  assert.match(block, /read_memory_file/);
  assert.ok(block.length < 400, `索引片段太长：${block.length}`);
  assert.equal(memoryIndexBlock([]), "");
});

test("重建落盘：索引 + 按天 + 专题，重复跑内容不变（幂等）", async () => {
  const base = await mkdtemp(join(tmpdir(), "memo-"));
  const first = await rebuildMemoryFiles(store(seed), "default", { base });
  assert.equal(first.total, 3);
  const dir = join(base, "default");
  const indexBefore = await readFile(join(dir, "MEMORY.md"), "utf8");
  assert.ok((await stat(join(dir, "2026-12-08.md"))).isFile());
  assert.ok((await stat(join(dir, "topics", "preferences.md"))).isFile());

  await rebuildMemoryFiles(store(seed), "default", { base });
  assert.equal(await readFile(join(dir, "MEMORY.md"), "utf8"), indexBefore);
});

test("读文件只能落在记忆目录内，越界与非法后缀都拒", async () => {
  const base = await mkdtemp(join(tmpdir(), "memo-"));
  await rebuildMemoryFiles(store(seed), "default", { base });
  const ok = await readMemoryFile("default", "2026-12-08.md", base);
  assert.match(ok.content, /主显示器/);
  const withPrefix = await readMemoryFile("default", "memory/2026-12-08.md", base);
  assert.match(withPrefix.content, /# 2026-12-08/);

  assert.throws(() => resolveMemoryPath("default", "../secret.md", base), /记忆目录之外|不许/);
  assert.throws(() => resolveMemoryPath("default", "/etc/passwd", base), /\.md|记忆目录之外/);
  assert.throws(() => resolveMemoryPath("default", "notes.txt", base), /\.md/);
  assert.throws(() => resolveMemoryPath("default", "", base), /路径为空/);
});
