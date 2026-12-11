/**
 * T3 第一步：公共循环件（正文累计 + 超时/中止守卫）。
 *
 * 原来任务侧在 model.ts 里手写了一遍「setTimeout + addEventListener('abort') +
 * 逐事件累计 delta」，聊天侧另有一套。抽出来之后先钉住语义，避免抽取时悄悄改变行为。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Observable, Subject } from "rxjs";
import { TextAccumulator, withRunGuard } from "../apps/server/src/engine/run-loop.ts";

test("TextAccumulator 只吃正文事件，chunk 与 content 都算", () => {
  const acc = new TextAccumulator();
  acc.push({ type: "TEXT_MESSAGE_CHUNK", delta: "你好" });
  acc.push({ type: "TEXT_MESSAGE_CONTENT", delta: "，世界" });
  acc.push({ type: "TOOL_CALL_START", delta: "不该算" });
  acc.push({ type: "TEXT_MESSAGE_CHUNK", delta: 42 as unknown as string });
  assert.equal(acc.text, "你好，世界");
  acc.reset();
  assert.equal(acc.text, "");
});

test("守卫原样透传事件并正常结束", async () => {
  const seen: string[] = [];
  await new Promise<void>((resolve) => {
    const subject = new Subject<{ type: string }>();
    subject
      .pipe(withRunGuard({ timeoutMs: 5_000 }))
      .subscribe({ next: (event) => seen.push(event.type), complete: () => resolve() });
    subject.next({ type: "RUN_STARTED" });
    subject.next({ type: "RUN_FINISHED" });
    subject.complete();
  });
  assert.deepEqual(seen, ["RUN_STARTED", "RUN_FINISHED"]);
});

test("超时会中止并带上可读原因", async () => {
  let aborted = 0;
  const error = await new Promise<Error>((resolve) => {
    new Observable<{ type: string }>(() => () => {})
      .pipe(
        withRunGuard({
          timeoutMs: 20,
          abort: () => (aborted += 1),
          timeoutMessage: "模型运行超过 1 分钟已超时",
        }),
      )
      .subscribe({ error: (err) => resolve(err as Error) });
  });
  assert.equal(aborted, 1);
  assert.match(error.message, /超过 1 分钟/);
});

test("外部 signal 中止时同样收口", async () => {
  const controller = new AbortController();
  let aborted = 0;
  const error = await new Promise<Error>((resolve) => {
    new Observable<{ type: string }>(() => () => {})
      .pipe(withRunGuard({ signal: controller.signal, abort: () => (aborted += 1) }))
      .subscribe({ error: (err) => resolve(err as Error) });
    controller.abort();
  });
  assert.equal(aborted, 1);
  assert.equal(error.message, "Task interrupted");
});

test("静默守卫：一直没有事件就在 idleMs 后失败", async () => {
  await new Promise<void>((resolve, reject) => {
    const subject = new Subject<{ type: string }>();
    let aborted = 0;
    subject.pipe(withRunGuard({ idleMs: 40, abort: () => (aborted += 1) })).subscribe({
      next: () => undefined,
      error: (error: Error) => {
        try {
          assert.match(error.message, /没有任何响应|TIMEOUT/);
          assert.equal(aborted, 1);
          resolve();
        } catch (failure) {
          reject(failure);
        }
      },
    });
    // 不发任何事件
  });
});

test("静默守卫：事件不断来时不会误杀", async () => {
  const seen: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const subject = new Subject<{ type: string }>();
    const timer = setInterval(() => subject.next({ type: "TEXT_MESSAGE_CHUNK" }), 20);
    subject.pipe(withRunGuard({ idleMs: 60 })).subscribe({
      next: (event) => seen.push(event.type),
      error: reject,
      complete: () => {
        clearInterval(timer);
        try {
          assert.ok(seen.length >= 5, `事件太少：${seen.length}`);
          resolve();
        } catch (failure) {
          reject(failure);
        }
      },
    });
    setTimeout(() => subject.complete(), 200);
  });
});
