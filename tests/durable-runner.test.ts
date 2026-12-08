import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { InMemoryAgentRunner } from "@copilotkit/runtime/v2";
import { Observable, of } from "rxjs";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { DurableAgentRunner } from "../apps/server/src/engine/durable-runner.ts";

let db: Store, directory: string, runner: DurableAgentRunner;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), "openmuse-runner-"));
  db = await createStore({ dataDir: directory });
  runner = new DurableAgentRunner(db);
});
after(async () => {
  await db.close();
  await rm(directory, { recursive: true, force: true });
});

const request = (threadId: string, messageId: string) =>
  ({
    threadId,
    agent: {} as never,
    input: { messages: [{ id: messageId, role: "user", content: "在吗" }] },
  }) as never;

/** 收集 observable 的事件（测试里只关心"跑没跑"与"有没有报错"）。 */
function collect(observable: Observable<unknown>) {
  return new Promise<{ events: unknown[]; error?: Error }>((resolve) => {
    const events: unknown[] = [];
    observable.subscribe({
      next: (event) => events.push(event),
      error: (error: Error) => resolve({ events, error }),
      complete: () => resolve({ events }),
    });
  });
}

test("同一轮被重复投递时只跑一次（客户端超时重发不该白跑第二遍）", async (t) => {
  let calls = 0;
  t.mock.method(InMemoryAgentRunner.prototype, "run", () => {
    calls += 1;
    // 模拟"跑得比较慢"，好让第二次投递落在它还没结束的时候
    const done = new Promise((resolve) => setTimeout(resolve, 120));
    return new Observable((subscriber) => {
      void done.then(() => {
        subscriber.next({ type: "RUN_FINISHED" });
        subscriber.complete();
      });
    });
  });
  const [first, second] = await Promise.all([
    collect(runner.run(request("t1", "m1"))),
    collect(runner.run(request("t1", "m1"))),
  ]);
  assert.equal(first.error, undefined);
  assert.equal(second.error, undefined);
  assert.equal(calls, 1, "重复投递不应该再跑一遍");
  // 重复的那次不再跑模型，但要按 AG-UI 协议回一条完整（空）流：
  // 首事件必须是 RUN_STARTED（真机报过 "First event must be RUN_STARTED"），中间带
  // duplicate_turn 标记（否则空流会被判 failed 并触发续跑），末尾 RUN_FINISHED 收口。
  const types = second.events.map((event) => (event as { type?: string }).type);
  assert.equal(types[0], "RUN_STARTED");
  assert.equal(types.at(-1), "RUN_FINISHED");
  const marker = second.events.find((event) => (event as { type?: string }).type === "CUSTOM");
  assert.equal((marker as { name?: string }).name, "duplicate_turn");
});

test("同一会话的另一轮会排队等前面跑完，而不是报 Thread already running", async (t) => {
  const order: string[] = [];
  t.mock.method(
    InMemoryAgentRunner.prototype,
    "run",
    (input: { input?: { messages?: { id?: string }[] } }) => {
      const id = input?.input?.messages?.[0]?.id ?? "?";
      order.push(`start:${id}`);
      return new Observable((subscriber) => {
        setTimeout(() => {
          order.push(`end:${id}`);
          subscriber.next({ type: "RUN_FINISHED" });
          subscriber.complete();
        }, 60);
      });
    },
  );
  const [first, second] = await Promise.all([
    collect(runner.run(request("t2", "m1"))),
    collect(runner.run(request("t2", "m2"))),
  ]);
  assert.equal(first.error, undefined);
  assert.equal(second.error, undefined);
  assert.deepEqual(order, ["start:m1", "end:m1", "start:m2", "end:m2"], "第二轮要等第一轮结束");
});

test("内存 runner 报 already running 时会自动重试，不把这一轮丢掉", async (t) => {
  let attempts = 0;
  t.mock.method(InMemoryAgentRunner.prototype, "run", () => {
    attempts += 1;
    if (attempts === 1)
      return new Observable((subscriber) => subscriber.error(new Error("Thread already running")));
    return of({ type: "RUN_FINISHED" });
  });
  const result = await collect(runner.run(request("t3", "m1")));
  assert.equal(result.error, undefined, "重试后应该正常完成");
  assert.equal(attempts, 2);
});

// 2026-12-08 现场：同一轮相隔 1 秒被投了两次，两遍都跑了模型，出了两份西安天气答案
// （turn 02:58:47 / 02:58:48）。旧判重在 `await hydrating` 之后，第一次读库的那几百毫秒里
// 第二次请求照样通过检查。占位改成进 run() 同步完成。
test("相隔一秒的重发也只跑一次（占位早于读库）", async (t) => {
  let calls = 0;
  t.mock.method(InMemoryAgentRunner.prototype, "run", () => {
    calls += 1;
    return new Observable((subscriber) => {
      setTimeout(() => {
        subscriber.next({ type: "RUN_FINISHED" });
        subscriber.complete();
      }, 900);
    });
  });
  const first = collect(runner.run(request("t-race", "m-race")));
  await new Promise((resolve) => setTimeout(resolve, 700));
  const second = await collect(runner.run(request("t-race", "m-race")));
  await first;
  assert.equal(calls, 1, "第二次投递不应该再跑一遍模型");
  assert.equal((second.events[0] as { type?: string }).type, "RUN_STARTED");
});
