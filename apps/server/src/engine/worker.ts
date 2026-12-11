import { randomUUID } from "node:crypto";
import type { AgentTask, RunEvent } from "../../../../packages/domain/src/agent.ts";
import { type TaskSecrets, taskSecrets } from "../credentials.ts";
import type { Store } from "../db.ts";
import { backgroundFailure } from "../log.ts";

export class LostLeaseError extends Error {
  constructor() {
    super("Task was paused, cancelled or taken over by another worker");
    this.name = "LostLeaseError";
  }
}
export interface TaskContext {
  signal: AbortSignal;
  guard(): Promise<void>;
  checkpoint(patch: Partial<AgentTask>): Promise<AgentTask>;
  event(kind: RunEvent["kind"], title: string, detail?: string, tool?: string): Promise<void>;
  /**
   * 这个任务的短时凭据（照 Muse：任务级 + 用完即销毁）。
   * 明文只在这条通道里出现；`redact()` 用来把日志/事件里的明文换成 …后6位。
   */
  secrets?: TaskSecrets;
}
export type TaskHandler = (
  owner: string,
  task: AgentTask,
  context: TaskContext,
) => Promise<Partial<AgentTask>>;
/** 单次任务执行的硬超时。可用 TASK_RUN_TIMEOUT_MS 覆盖。 */
const RUN_TIMEOUT_MS = Number(process.env.TASK_RUN_TIMEOUT_MS ?? 10 * 60_000);

export class TaskWorker {
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private stopping = false;
  private active = new Map<string, AbortController>();
  /** 正在跑的任务（测试与停机用 idle() 等它们收尾）。 */
  private inflight = new Set<Promise<unknown>>();
  lastTickAt?: string;
  constructor(
    private readonly db: Store,
    private readonly execute: TaskHandler,
    private readonly options: {
      now?: () => number;
      leaseMs?: number;
      pollMs?: number;
      settled?: (owner: string, task: AgentTask) => Promise<void>;
    } = {},
  ) {}
  private now() {
    return this.options.now?.() ?? Date.now();
  }
  get running() {
    return Boolean(this.timer);
  }
  start() {
    if (this.timer) return;
    this.stopping = false;
    this.timer = setInterval(() => {
      // Timer callbacks cannot await runs; each run owns its durable error state.
      void this.pass(false).catch((error) => backgroundFailure("task worker tick", error));
    }, this.options.pollMs ?? 1000);
    void this.pass(false).catch((error) => backgroundFailure("initial task worker tick", error));
  }
  async stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const controller of this.active.values()) controller.abort();
    while (this.active.size || this.ticking) await new Promise((r) => setTimeout(r, 10));
  }
  abort(taskId: string) {
    this.active.get(taskId)?.abort();
  }
  /** 等这一轮派出去的都跑完。调度本身不等任务（否则一个长任务会堵住整条队列）。 */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }

  /** 等这一轮任务跑完再返回（测试用；网关里的定时器走非阻塞的 pass(false)）。 */
  async tick(): Promise<void> {
    await this.pass(true);
  }

  private async pass(awaitRuns: boolean) {
    if (this.stopping) return;
    if (this.running)
      await this.db.put("system", "worker-status", {
        id: "tasks",
        lastTickAt: new Date(this.now()).toISOString(),
      });
    if (this.ticking) return;
    this.ticking = true;
    this.lastTickAt = new Date(this.now()).toISOString();
    try {
      const records = await this.db.scan<AgentTask>("tasks");
      // Build a map of taskId -> owner from the scanned records
      const taskOwnerMap = new Map<string, string | undefined>();
      for (const { owner, value } of records) {
        taskOwnerMap.set(value.id, value.owner);
      }
      // Collect threadIds (owner) of tasks currently running/claimed in this worker
      const activeOwners = new Set<string>();
      for (const taskId of this.active.keys()) {
        const owner = taskOwnerMap.get(taskId);
        if (owner) activeOwners.add(owner);
      }
      // Also collect threadIds of tasks in running/queued/waiting_approval status in DB
      // (This handles multi-worker deployments)
      const runningTasks = records.filter(({ value: t }) =>
        !this.active.has(t.id) && (t.status === "running" || t.status === "waiting_approval"),
      );
      for (const { value: t } of runningTasks) {
        if (t.owner) activeOwners.add(t.owner);
      }

      const due = records.filter(
        ({ value: t }) =>
          !this.active.has(t.id) &&
          !activeOwners.has(t.owner ?? "") && // Prevent concurrent claims for same threadId
          (t.status === "queued" ||
            (t.status === "scheduled" && Date.parse(t.nextRunAt ?? "") <= this.now()) ||
            (t.status === "running" && Date.parse(t.leaseUntil ?? "") <= this.now()) ||
            t.status === "waiting_approval"),
      );
      // Deduplicate by owner: only keep the first task for each owner
      const seenOwners = new Set<string>();
      const deduplicatedDue = [];
      for (const record of due) {
        const owner = record.value.owner ?? "";
        if (owner && seenOwners.has(owner)) continue;
        if (owner) seenOwners.add(owner);
        deduplicatedDue.push(record);
      }

      const eligible = [];
      for (const record of deduplicatedDue) {
        if (record.value.status === "waiting_approval") {
          const action = record.value.actionId
            ? await this.db.get<{ status: string; expiresAt?: string }>(
                record.owner,
                "actions",
                record.value.actionId,
              )
            : null;
          if (
            record.value.actionId &&
            action?.status === "awaiting_review" &&
            Date.parse(action.expiresAt ?? "") <= this.now()
          )
            await this.db.compareAndSwap(
              record.owner,
              "actions",
              record.value.actionId,
              { status: "awaiting_review", expiresAt: action.expiresAt },
              { status: "expired" },
            );
          else if (action && ["awaiting_review", "executing"].includes(action.status)) continue;
        }
        // Track this task's owner to prevent other tasks with same threadId from being eligible
        if (record.value.owner) activeOwners.add(record.value.owner);
        eligible.push(record);
        // 6 个：父拆 5 个子任务时，它们能和别的线一起跑，而不是排队等下一轮 tick
        if (eligible.length === 6) break;
      }
      // 不 await：tick 只负责「发现 + 派发」，跑任务可能几十分钟。
      // 之前这里 await Promise.all(...)，一个长任务就把整个 tick 按住，
      // 期间新入队的任务（包括刚拆出来的子任务）全停在 queued。
      for (const { owner, value } of eligible) {
        const running = this.run(owner, value)
          .catch((error) => backgroundFailure("task run", error))
          .finally(() => this.inflight.delete(running));
        this.inflight.add(running);

        // tick()（测试）要等这一轮跑完；定时器走 pass(false)，不阻塞下一次扫描
        if (awaitRuns) await Promise.allSettled([...this.inflight]);
      }
    } finally {
      this.ticking = false;
    }
  }
  private async run(owner: string, previous: AgentTask) {
    if (this.stopping) return;
    const leaseId = randomUUID(),
      leaseMs = this.options.leaseMs ?? 60000;
    const expected: Record<string, unknown> = {
      status: previous.status,
      leaseId: previous.leaseId ?? null,
    };
    if (previous.status === "running") expected.leaseUntil = previous.leaseUntil;
    let task = await this.db.compareAndSwap<AgentTask>(owner, "tasks", previous.id, expected, {
      status: "running",
      leaseId,
      leaseUntil: new Date(this.now() + leaseMs).toISOString(),
      updatedAt: new Date(this.now()).toISOString(),
      attempts: previous.attempts + 1,
    });
    if (!task) return;
    const controller = new AbortController();
    this.active.set(task.id, controller);
    const taskId = task.id;
    const guard = async () => {
      const latest = await this.db.get<AgentTask>(owner, "tasks", taskId);
      if (controller.signal.aborted || latest?.leaseId !== leaseId || latest.status !== "running")
        throw new LostLeaseError();
    };
    const checkpoint = async (patch: Partial<AgentTask>) => {
      if (controller.signal.aborted) throw new LostLeaseError();
      const next = await this.db.compareAndSwap<AgentTask>(
        owner,
        "tasks",
        taskId,
        { leaseId, status: "running" },
        { ...patch, updatedAt: new Date(this.now()).toISOString() },
      );
      if (!next) throw new LostLeaseError();
      task = next;
      return next;
    };
    const event = async (kind: RunEvent["kind"], title: string, detail = "", tool?: string) => {
      await guard();
      await this.db.put(owner, "run-events", {
        id: randomUUID(),
        taskId,
        date: new Date(this.now()).toISOString(),
        kind,
        title,
        detail,
        ...(tool ? { tool } : {}),
      });
    };
    const startedAt = new Date(this.now()).toISOString();
    const heartbeat = setInterval(
      () => {
        void this.db
          .compareAndSwap(
            owner,
            "tasks",
            taskId,
            { leaseId, status: "running" },
            { leaseUntil: new Date(this.now() + leaseMs).toISOString() },
          )
          .then((value) => {
            if (!value) controller.abort();
          })
          .catch(() => controller.abort());
      },
      Math.max(10, Math.floor(leaseMs / 3)),
    );
    try {
      await this.db.put(owner, "runs", {
        id: leaseId,
        taskId,
        startedAt,
        status: "running",
      });
      // 硬超时：execute 里可能有忽略 abort 的调用（浏览器冷启动、外部 HTTP）。
      // 一旦它不返回，tick 的 `if (this.ticking) return` 会把之后**所有**任务堵死
      // —— 实测监控任务因此永远不触发，整个任务队列停摆。
      let runTimer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        this.execute(owner, task, {
          signal: controller.signal,
          guard,
          checkpoint,
          event,
          secrets: await taskSecrets(this.db, owner, task),
        }),
        new Promise<never>((_, reject) => {
          runTimer = setTimeout(() => {
            controller.abort();
            reject(new Error(`任务执行超过 ${Math.round(RUN_TIMEOUT_MS / 60000)} 分钟已中止`));
          }, RUN_TIMEOUT_MS);
          runTimer.unref?.();
        }),
      ]).finally(() => {
        if (runTimer) clearTimeout(runTimer);
      });
      await checkpoint({ ...result, leaseId: null, leaseUntil: null });
      await this.db.put(owner, "runs", {
        id: leaseId,
        taskId,
        startedAt,
        finishedAt: new Date(this.now()).toISOString(),
        status: result.status ?? task.status,
      });
    } catch (error) {
      if (error instanceof LostLeaseError || controller.signal.aborted) {
        await this.db.compareAndSwap(
          owner,
          "tasks",
          taskId,
          { leaseId, status: "running" },
          { status: "queued", leaseId: null, leaseUntil: null },
        );
      } else {
        const detail = error instanceof Error ? error.message : "任务执行失败";
        await event("error", "任务需要处理", detail).catch((error) =>
          backgroundFailure("record task error", error),
        );
        await this.db.compareAndSwap(
          owner,
          "tasks",
          taskId,
          { leaseId, status: "running" },
          {
            status: "failed",
            error: detail,
            leaseId: null,
            leaseUntil: null,
            updatedAt: new Date(this.now()).toISOString(),
          },
        );
      }
      await this.db.compareAndSwap(
        owner,
        "runs",
        leaseId,
        { status: "running" },
        {
          status: controller.signal.aborted ? "interrupted" : "failed",
          finishedAt: new Date(this.now()).toISOString(),
        },
      );
    } finally {
      clearInterval(heartbeat);
      this.active.delete(taskId);
    }
    const settled = await this.db.get<AgentTask>(owner, "tasks", taskId);
    if (settled && this.options.settled) await this.options.settled(owner, settled);
  }
}
