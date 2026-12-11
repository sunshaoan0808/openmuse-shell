/**
 * 任务执行循环里与「跑一轮」有关的公共部分（T3 第一步）。
 *
 * 两条引擎（mastra 聊天 / tanstack 任务）此前各写一份「订阅事件流、累计文字、
 * 超时中止、把错误统一成 RUN_ERROR」的逻辑：任务的在 `model.ts`，聊天的在
 * `mastra-engine.ts`（带重试与步数上报）。这里先抽出两边语义一致的部分：
 *
 * - `TextAccumulator`：从 AG-UI 事件里累计正文（chunk / content 两种事件都认）
 * - `withRunGuard`：给事件流加超时与中止，超时/中止时调用 `abort()`
 *
 * 只有任务侧接入了 `withRunGuard` 的超时；聊天侧的超时与重试仍留在自己的包装里，
 * 等真正合流那一步再挪 —— 那一步会改行为，不该混在纯抽取里。
 */
import { Observable } from "rxjs";

export interface RunEventLike {
  type?: string;
  delta?: unknown;
  message?: unknown;
}

/** AG-UI 的两种正文事件：增量 chunk 与整段 content。 */
const TEXT_EVENTS = new Set(["TEXT_MESSAGE_CHUNK", "TEXT_MESSAGE_CONTENT"]);

export class TextAccumulator {
  private buffer = "";
  /** 单轮正文上限：网关偶发重放同一段增量，累计成几 GB 直接把进程 OOM 掉。 */
  static readonly MAX_CHARS = 400_000;
  private capped = false;

  /** 喂一个事件；只有正文事件会有副作用。 */
  push(event: RunEventLike): void {
    if (!event.type || !TEXT_EVENTS.has(event.type)) return;
    if (typeof event.delta !== "string") return;
    if (this.capped) return;
    if (this.buffer.length + event.delta.length > TextAccumulator.MAX_CHARS) {
      this.capped = true;
      console.error({
        context: { phase: "text-accumulator" },
        reason: "text capped",
        at: this.buffer.length,
      });
      return;
    }
    this.buffer += event.delta;
  }

  get text(): string {
    return this.buffer;
  }

  reset(): void {
    this.buffer = "";
    this.capped = false;
  }
}

/**
 * 给事件流套上超时与中止：
 * - 到 `timeoutMs` 还没结束 → 调 `abort()`，并以 `模型运行超过 N 分钟已超时` 报错
 * - `signal` 被中止 → 调 `abort()`，并以 `Task interrupted` 报错
 * - 其余事件原样透传；流结束时清理定时器与监听
 *
 * 不传 `timeoutMs` 就只有中止语义（聊天侧目前采用这种）。
 */
export function withRunGuard<T extends RunEventLike>(options: {
  /**
   * 两次事件之间最长静默；0/未传 = 不启用。
   *
   * 为什么需要：上游 429 不会立刻报错，SDK 自己退避重试。实测 gpt-5.6-luna 限流时
   * 任务在「运行中」挂了 6 分钟、一个事件都没有，用户看到的是「发出去没反应」。
   * 整轮超时（默认 15 分钟）太晚，这里按「多久没有动静」判定，尽早变成可重试的失败。
   */
  idleMs?: number;
  idleMessage?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  abort?: () => void;
  timeoutMessage?: string;
}): (source: Observable<T>) => Observable<T> {
  return (source) =>
    new Observable<T>((subscriber) => {
      let settled = false;
    let idleTimer: NodeJS.Timeout | undefined;
    const clearIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = undefined;
    };
    const armIdle = () => {
      if (!options.idleMs || options.idleMs <= 0) return;
      clearIdle();
      idleTimer = setTimeout(
        () =>
          finish(
            new Error(
              options.idleMessage ??
                `上游 ${Math.round((options.idleMs ?? 0) / 1000)} 秒没有任何响应（TIMEOUT）`,
            ),
          ),
        options.idleMs,
      );
    };
      const finish = (error: unknown) => {
        if (settled) return;
        settled = true;
        options.abort?.();
        subscriber.error(error);
      };
      const timer =
        options.timeoutMs && options.timeoutMs > 0
          ? setTimeout(
              () => finish(new Error(options.timeoutMessage ?? "这一轮运行超时已中止")),
              options.timeoutMs,
            )
          : undefined;
      const onAbort = () => finish(new Error("Task interrupted"));
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) onAbort();
    armIdle();

      const subscription = source.subscribe({
        next: (value) => {
          if (settled) return;
          armIdle();
          subscriber.next(value);
        },
        error: (error) => {
          if (settled) return;
          settled = true;
          subscriber.error(error);
        },
        complete: () => {
          if (settled) return;
          settled = true;
          subscriber.complete();
        },
      });

      return () => {
        if (timer) clearTimeout(timer);
        clearIdle();
        options.signal?.removeEventListener("abort", onAbort);
        subscription.unsubscribe();
      };
    });
}
