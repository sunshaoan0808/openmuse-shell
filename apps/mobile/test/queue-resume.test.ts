/**
 * 「按过停止之后，新消息永远排队中」—— 这个死锁的回归测试。
 *
 * 现场：点一次停止 → `stop()` 里 `queue.pause()`；之后发消息，`send()` 原来只在
 * 「不忙 / 不在跑 / 没有积压」时才 `resume()`，而刚停止之后这三个条件经常同时
 * 不成立。于是消息进了 paused 队列，`pump()` 直接 return，再也没人泵它：
 * 界面永远「排队中」，服务端连一个 run 请求都收不到。
 *
 * 队列本身「暂停就不发、恢复才发」的语义已有 conversation-queue.test.ts 覆盖，
 * 这里只钉住新增的那条：**用户发送必须把闸门打开，且不挂任何前置条件**。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ConversationQueue } from "../src/conversation-queue.ts";

test("暂停的队列：用户按下发送后必须恢复并投递", async () => {
  const queue = new ConversationQueue();
  const received: string[] = [];
  queue.pause();
  queue.enqueue({ id: "1", text: "讲讲你的新功能" });
  await queue.flush(async ({ id }) => {
    received.push(id);
  });
  assert.deepEqual(received, [] as string[], "暂停期间不该发出去");

  // send() 里做的那一步
  queue.resume();
  await queue.flush(async ({ id }) => {
    received.push(id);
  });
  assert.deepEqual(received, ["1"], "恢复后必须把这条发出去");
});

test("chat.tsx 的 send() 必须无条件 resume —— 不能被 busy/isRunning/pending 挡住", () => {
  const src = readFileSync(new URL("../src/chat.tsx", import.meta.url).pathname, "utf8");
  const start = src.indexOf("function send() {");
  assert.ok(start > 0, "chat.tsx 里找不到 send()");
  const body = src.slice(start, src.indexOf("\n    }", start));

  assert.match(body, /queue\.resume\(\)/, "send() 必须调用 queue.resume()");
  assert.equal(
    /if\s*\([^)]*agent\.isRunning[^)]*\)\s*\n\s*queue\.resume\(\)/.test(body),
    false,
    "resume 不能挂在 isRunning 条件后面：按过停止后它常年为 true",
  );
  assert.equal(
    /pending\.length\s*\)\s*\n\s*queue\.resume\(\)/.test(body),
    false,
    "resume 不能被 pending.length 挡住：队列里正压着消息才更需要它",
  );
});

test("泵收尾必须补探一次 —— 否则「resume 紧接 enqueue」会把消息搁浅", () => {
  const src = readFileSync(
    new URL("../src/conversation-queue.ts", import.meta.url).pathname,
    "utf8",
  );
  const tail = src.slice(src.indexOf("this.cyclePromise = undefined;"));
  assert.match(
    tail,
    /const due = this\.state\.pending\.some\([\s\S]{0,80}\)/,
    "补探前必须先判断有没有「到期」的消息",
  );
  assert.match(
    tail,
    /if \(!this\.state\.paused && due\) void this\.pump\(\)/,
    "runCycle 结束时要再探一次：新消息可能恰好在循环退出后入队",
  );
});

test("不再弹「已发送」黑框 —— 消息出现在对话里就是回执", () => {
  const src = readFileSync(new URL("../src/chat.tsx", import.meta.url).pathname, "utf8");
  assert.equal(
    /notify\(\s*["']已发送["']\s*\)/.test(src),
    false,
    "chat.tsx 不应再有「已发送」提示",
  );
});
