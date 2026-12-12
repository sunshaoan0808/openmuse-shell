import {
  findRecurringIntents,
  findRecurringTaskKinds,
  findSchedulingCandidates,
  type ChatMessageLike,
} from "./idea-sources.ts";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import {
  type AgentArtifact,
  type AgentIdentity,
  type AgentMemory,
  type AgentNotification,
  type AgentTask,
  type AgentWorkspace,
  createTaskSchema,
  type Evidence,
  type Goal,
  goalInputSchema,
  type Idea,
  type Monitor,
  monitorInputSchema,
  type RunEvent,
} from "../../../../packages/domain/src/agent.ts";
import type {
  ActionProposal,
  Artifact,
  BrowserSession,
  Mail,
  ProposalInput,
} from "../../../../packages/domain/src/index.ts";
import type { ActionService } from "../actions.ts";
import type { BrowserService } from "../browser.ts";
import { ComputerService } from "../computer.ts";
import type { Config } from "../config.ts";
import {
  listCredentials,
  mintCredential,
  revokeCredential,
  revokeForTask,
  sweepExpired,
} from "../credentials.ts";
import type { Store } from "../db.ts";
import { AppError } from "../errors.ts";
import type { Files } from "../files.ts";
import { revokeGitHandles } from "../git-proxy.ts";
import { backgroundFailure } from "../log.ts";
import { defaultSandboxRoot, destroySandbox } from "../sandbox.ts";
import { SearchService } from "../search.ts";
import type { WorkspaceService } from "../workspace.ts";
import { activityForTask } from "./activity-fold.ts";
import { getApprovalService } from "./approval-store.ts";
import { compactConversation } from "./compaction.ts";
import { analyzeSpending } from "./finance.ts";
import { rebuildMemoryFiles } from "./memory-files.ts";
import { consolidateMemories } from "./memory-consolidate.ts";
import { executeModelTask } from "./model.ts";
import {
  countPageDiff,
  describePageDiff,
  diffPage,
  pageLines,
  withoutRelativeTimes,
} from "./page-diff.ts";
import { collectSalvageable } from "./sandbox-salvage.ts";
import { LostLeaseError, type TaskContext, TaskWorker } from "./worker.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const date = () => new Date().toISOString();
/** 一个 change 监控上次保存的页面：hash、去掉相对时间的指纹、正文行。 */
type MonitorPage = { id: string; hash?: string; timelessHash?: string; lines: string[] };
const terminal = new Set(["succeeded", "failed", "cancelled"]);
export class AgentService {
  readonly worker: TaskWorker;
  private maintenance?: ReturnType<typeof setInterval>;
  private refreshing = false;
  constructor(
    readonly db: Store,
    readonly config: Config,
    readonly workspace: WorkspaceService,
    readonly files: Files,
    readonly actions: ActionService,
    readonly browser: BrowserService,
    readonly computer: ComputerService = new ComputerService(db, config),
    readonly search: SearchService = new SearchService(config, browser),
  ) {
    this.worker = new TaskWorker(db, (owner, task, context) => this.execute(owner, task, context), {
      settled: (owner, task) => this.publishOutcome(owner, task),
    });
  }
  start() {
    this.worker.start();
    // Maintenance is independent of the HTTP response and reconciles durable records.
    void this.maintain().catch((error) => backgroundFailure("initial maintenance", error));
    this.maintenance = setInterval(() => {
      void this.maintain().catch((error) => backgroundFailure("maintenance", error));
    }, 60000);
  }
  async stop() {
    if (this.maintenance) clearInterval(this.maintenance);
    this.maintenance = undefined;
    await this.worker.stop();
    while (this.refreshing) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  /** 会话压缩节流：同一线程 10 分钟内最多压一次（压缩要调模型，不能每分钟都跑）。 */
  private compactionAt = new Map<string, number>();

  private async maintain() {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      // 电脑命令是审计流水，每条带着 stdout（可能几十 KB）。之前没有保留策略，
      // 三个月攒到 5.5 万条 / 6.1GB，`db.list` 一次全读进内存直接把进程 OOM 掉。
      // 每个 owner 只留最近 300 条。
      const byOwner = new Map<string, { id: string; updatedAt?: string }[]>();
      for (const { owner, value } of await this.db.scan<{ id: string; updatedAt?: string }>(
        "computer-commands",
      )) {
        const list = byOwner.get(owner) ?? [];
        list.push(value);
        byOwner.set(owner, list);
      }
      for (const [owner, list] of byOwner) {
        if (list.length <= 300) continue;
        const stale = list
          .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))
          .slice(300);
        for (const command of stale) await this.db.remove(owner, "computer-commands", command.id);
      }
      // 会话窗口压缩：超出 6 万字预算的那段先提炼成记忆，再移出上下文。
      // 截断会丢信息，压缩不丢 —— 这是「借鉴 Muse 记忆分层」缺的那一半。
      for (const { owner, value } of await this.db.scan<{ id: string; messages?: unknown[] }>(
        "conversations",
      )) {
        const messages = (value.messages ?? []) as {
          id?: string;
          role?: string;
          content?: unknown;
        }[];
        if (messages.length < 60) continue;
        const key = `${owner}:${value.id}`;
        const last = this.compactionAt.get(key) ?? 0;
        if (Date.now() - last < 10 * 60_000) continue;
        this.compactionAt.set(key, Date.now());
        try {
          const outcome = await compactConversation(this.db, owner, value.id, messages);
          if (outcome.compacted)
            console.log(
              `[compaction] ${owner}/${value.id} 压缩 ${outcome.compacted} 条 → 记忆 ${outcome.facts} 条`,
            );
          // 库是真源，文件是视图：压缩完立刻重渲染，MEMORY.md 不会停在旧条数
          if (outcome.facts) await rebuildMemoryFiles(this.db, owner);
        } catch (error) {
          console.warn(`[compaction] ${owner}/${value.id} 失败：`, error);
        }
      }

      // 记忆语义合并：空闲时把"说同一件事的不同表达"合并掉。
      // 条件：没有 running/queued 任务（空闲）、距上次 ≥ 10 分钟、自上次以来新增 ≥ 8 条
      // 失败只记事件，不能影响 maintain 的其它工作
      // 每个 owner 只检查一次：scan 是按记录吐的，直接循环会对同一个 owner 反复 list
      const owners = new Set<string>();
      for (const { owner } of await this.db.scan<{ id: string }>("tasks")) owners.add(owner);
      for (const owner of owners) {
        // 检查是否有 running/queued 任务
        const tasks = await this.db.list<AgentTask>(owner, "tasks");
        const hasActiveTask = tasks.some(
          (t) => t.status === "running" || t.status === "queued" || t.status === "waiting_approval",
        );
        if (hasActiveTask) continue;

        try {
          const outcome = await consolidateMemories(this.db, owner, {
            complete: async (prompt) => {
              // 巩固可走独立通道：主通道是推理模型，额度常被 reasoning 吃光、content 为空。
              const base = (
                process.env.CONSOLIDATE_BASE_URL ??
                process.env.OPENAI_BASE_URL ??
                ""
              ).replace(/\/+$/, "");
              if (!base) return { error: "未配置 OPENAI_BASE_URL" };
              const apiKey = process.env.CONSOLIDATE_API_KEY ?? process.env.OPENAI_API_KEY;
              // 同一模型时好时坏（空返回 / 网关 500）：按逗号拆成候选，每个最多两次。
              const models = (
                process.env.CONSOLIDATE_MODEL ??
                process.env.SEDIMENT_MODEL ??
                process.env.MODEL ??
                "gpt-4o-mini"
              )
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean);
              let lastError = "没有可用模型";

              for (const model of models) {
                for (let attempt = 1; attempt <= 2; attempt += 1) {
                  try {
                    const res = await fetch(`${base}/chat/completions`, {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
                      },
                      body: JSON.stringify({
                        model,
                        messages: [{ role: "user", content: prompt }],
                        max_tokens: 4000,
                        temperature: 0,
                      }),
                      signal: AbortSignal.timeout(150_000),
                    });
                    if (!res.ok) {
                      lastError = `HTTP ${res.status} ${(await res.text()).slice(0, 200)}`;
                      continue;
                    }
                    const data = (await res.json()) as {
                      choices?: {
                        message?: { content?: string; reasoning_content?: string };
                        finish_reason?: string;
                      }[];
                      usage?: Record<string, unknown>;
                      error?: { message?: string; code?: string };
                    };
                    if (data?.error) {
                      lastError = `网关报错：${data.error.message ?? data.error.code ?? "未知"}`;
                      continue;
                    }
                    const message = data?.choices?.[0]?.message;
                    const text = message?.content?.trim() || message?.reasoning_content?.trim();
                    if (!text) {
                      lastError = "模型没有返回内容";
                      console.warn(
                        `[consolidate] ${model} 第 ${attempt} 次空返回 usage=${JSON.stringify(data?.usage ?? {})}`,
                      );
                      continue;
                    }
                    if (attempt > 1) console.log(`[consolidate] ${model} 第 ${attempt} 次成功`);
                    return { text };
                  } catch (error) {
                    lastError = error instanceof Error ? error.message : String(error);
                  }
                }
                console.warn(`[consolidate] ${model} 两次都没成：${lastError}`);
              }
              return { error: lastError };
            },
            logSink: this.db,
          });
          if (outcome.skipped) {
            console.log(`[consolidate] ${owner} 跳过：${outcome.skipped}`);
          } else if (outcome.merged?.length) {
            console.log(
              `[consolidate] ${owner} 合并 ${outcome.merged.length} 组，删除 ${outcome.merged.flatMap((g) => g.dropped).length} 条`,
            );
            // 合并后重渲染记忆文件
            await rebuildMemoryFiles(this.db, owner);
          }
        } catch (error) {
          console.warn(`[consolidate] ${owner} 失败：`, error);
        }
      }

      // Recover publications if the process exited after committing an outcome.
      for (const { owner, value } of await this.db.scan<AgentTask>("tasks"))
        await this.publishOutcome(owner, value);
      for (const { owner, value } of await this.db.scan<Monitor>("monitors"))
        await this.activateMonitor(owner, value);
      for (const { owner, value } of await this.db.scan<Idea>("ideas"))
        if (
          value.status === "accepted" &&
          value.taskId &&
          !(await this.db.get(owner, "tasks", value.taskId))
        )
          await this.decideIdea(owner, value.id, "accept").catch(async (error) => {
            backgroundFailure("recover accepted idea", error);
            await this.notify(
              owner,
              "已采纳的灵感需要处理",
              "Open the idea again after making room for another task.",
              undefined,
              `idea-recovery:${value.id}`,
            );
          });
      for (const { owner, value } of await this.db.scan<{ id: string; lastIdeasAt?: string }>(
        "agent-settings",
      )) {
        if (value.id !== "identity") continue;
        if (!value.lastIdeasAt || Date.now() - Date.parse(value.lastIdeasAt) > 15 * 60000)
          await this.refreshIdeas(owner).catch(async () => {
            await this.notify(
              owner,
              "来源刷新需要处理",
              "Reconnect the source or refresh Ideas to see the error.",
              undefined,
              `source-error:${Math.floor(Date.now() / 3600000)}`,
            );
          });
      }
    } finally {
      this.refreshing = false;
    }
  }
  async ensure(owner: string) {
    await this.db.insertIfAbsent(owner, "agent-settings", {
      id: "identity",
      name: "OpenMuse",
      tone: "warm",
    });
  }
  async snapshot(owner: string): Promise<AgentWorkspace> {
    await this.ensure(owner);
    const [tasks, goals, monitors, ideas, memories, artifacts, notifications, identity] =
      await Promise.all([
        this.db.list<AgentTask>(owner, "tasks"),
        this.db.list<Goal>(owner, "goals"),
        this.db.list<Monitor>(owner, "monitors"),
        this.db.list<Idea>(owner, "ideas"),
        this.db.list<AgentMemory>(owner, "memories"),
        this.db.list<AgentArtifact>(owner, "agent-artifacts"),
        this.db.list<AgentNotification>(owner, "notifications"),
        this.db.get<AgentIdentity>(owner, "agent-settings", "identity"),
      ]);
    const heartbeat = await this.db.get<{ lastTickAt: string }>("system", "worker-status", "tasks");
    // 每个任务带上"最近一步"：任务列表要像 Muse 那样，行里直接显示它刚做了什么
    const runEvents = await this.db.list<RunEvent>(owner, "run-events");
    const latestStep = new Map<string, RunEvent>();
    for (const event of runEvents) {
      if (!event.taskId) continue;
      const current = latestStep.get(event.taskId);
      if (!current || event.date > current.date) latestStep.set(event.taskId, event);
    }
    const tasksWithSteps = tasks.map((task) => {
      const step = latestStep.get(task.id);
      // 任务流：直接由这个任务的 step 事件折出来（客户端不用再各写一份）
      const activity = activityForTask(task, runEvents);
      return step
        ? {
            ...task,
            activity,
            lastStep: {
              kind: step.kind,
              title: step.title,
              detail: step.detail ?? "",
              date: step.date,
            },
          }
        : { ...task, activity };
    });
    return {
      // 子任务不进顶层清单：父那条线负责收口，列表里只留父
      tasks: tasksWithSteps.filter((task) => !task.parentId),
      goals,
      monitors,
      ideas,
      memories,
      artifacts,
      notifications,
      identity: identity ?? { name: "OpenMuse", tone: "warm" },
      worker: {
        running:
          this.worker.running ||
          Boolean(heartbeat && Date.now() - Date.parse(heartbeat.lastTickAt) < 15000),
        lastTickAt: heartbeat?.lastTickAt ?? this.worker.lastTickAt,
      },
    };
  }
  async getTask(owner: string, id: string) {
    const task = await this.db.get<AgentTask>(owner, "tasks", id);
    if (!task) throw new AppError("找不到这个任务", 404);
    return task;
  }
  async detail(owner: string, id: string) {
    const task = await this.getTask(owner, id);
    const files = (await this.db.list<Artifact>(owner, "files")).filter((file) =>
      task.artifactIds.includes(file.id),
    );
    const browsers = (await this.db.list<BrowserSession>(owner, "browsers")).filter((browser) =>
      [task.state.browserId, task.state.sessionId].includes(browser.id),
    );
    return {
      task,
      files: files.map((file) => this.files.signed(owner, file)),
      browsers: browsers.map((browser) => this.browser.decorate(owner, browser)),
      events: (await this.db.list<RunEvent>(owner, "run-events"))
        .filter((e) => e.taskId === id)
        .sort((a, b) => a.date.localeCompare(b.date)),
      artifacts: (await this.db.list<AgentArtifact>(owner, "agent-artifacts")).filter(
        (a) => a.taskId === id,
      ),
    };
  }
  async createTask(owner: string, raw: unknown, idempotencyKey?: string, held = false) {
    const input = createTaskSchema.parse(raw);
    if (input.goalId && !(await this.db.get(owner, "goals", input.goalId)))
      throw new AppError("找不到这个目标", 404);
    // 子任务只允许一层：父可以是普通任务，父自己不能再有父。
    // 不加这条，模型会拆出「孙任务」——等待链没有尽头，也说不清谁该收口。
    let parentId: string | undefined;
    if (input.parentId) {
      const parent = await this.db.get<AgentTask>(owner, "tasks", input.parentId);
      if (!parent) throw new AppError("找不到父任务", 404);
      if (parent.parentId) throw new AppError("子任务不能再拆子任务", 409);
      parentId = parent.id;
    }
    const id = idempotencyKey ? hash(`task:${idempotencyKey}`) : randomUUID();
    const existing = await this.db.get<AgentTask>(owner, "tasks", id);
    if (existing) {
      existing.merged = false;
      return existing;
    }

    // Task ownership: if threadId is provided, check for existing non-terminal task with same threadId
    if (input.threadId) {
      const tasks = await this.db.list<AgentTask>(owner, "tasks");
      const sameThread = tasks.find(
        (t) => t.threadId === input.threadId && !terminal.has(t.status),
      );
      if (sameThread) {
        // Found existing non-terminal task for this threadId
        if (sameThread.status === "waiting_input") {
          // Treat new prompt as user's answer to the waiting task
          const answered = await this.answer(owner, sameThread.id, input.prompt, input.input as Record<string, string | boolean>);
          await this.db.put(owner, "run-events", {
            id: randomUUID(),
            taskId: sameThread.id,
            date: date(),
            kind: "status",
            title: "用户追加输入",
            detail: "并入等待输入的任务",
          });
          answered.merged = true;
          return answered;
        }
        // For running tasks: use steer() so the instruction takes effect in the next round
        if (sameThread.status === "running") {
          const steerResult = await this.steer(owner, sameThread.id, input.prompt);
          // Also merge input fields
          const mergedInput = { ...sameThread.input, ...input.input };
          if (Object.keys(mergedInput).length > 0) {
            await this.db.compareAndSwap<AgentTask>(
              owner,
              "tasks",
              sameThread.id,
              { status: sameThread.status, updatedAt: sameThread.updatedAt },
              { input: mergedInput, updatedAt: date() },
            );
          }
          const result = await this.getTask(owner, sameThread.id);
          result.merged = true;
          return result;
        }
        // For queued/waiting_approval/scheduled/paused: merge prompt into existing task
        const mergedPrompt = `${sameThread.prompt}\n\n---\n[用户追加] ${input.prompt}`;
        const mergedInput = { ...sameThread.input, ...input.input };
        const updated = await this.db.compareAndSwap<AgentTask>(
          owner,
          "tasks",
          sameThread.id,
          { status: sameThread.status, updatedAt: sameThread.updatedAt },
          {
            prompt: mergedPrompt,
            input: mergedInput,
            updatedAt: date(),
          },
        );
        if (!updated) throw new AppError("任务已变更，刷新后重试", 409);
        await this.db.put(owner, "run-events", {
          id: randomUUID(),
          taskId: sameThread.id,
          date: date(),
          kind: "status",
          title: "任务已合并",
          detail: `并入同一会话的新任务：${input.prompt.slice(0, 80)}`,
        });
        updated.merged = true;
        return updated;
      }
    }

    if (
      (await this.db.list<AgentTask>(owner, "tasks")).filter((t) => !terminal.has(t.status))
        .length >= 100
    )
      throw new AppError("先完成或取消一些任务，再添加新的", 409);
    const titles =
      input.kind === "document"
        ? ["找到原始文档", "填写新的副本", "准备回复", "等你的决定", "记录结果"]
        : input.kind === "monitor"
          ? ["检查来源", "与上次观察对比", "报告有意义的变化"]
          : input.kind === "finance"
            ? ["校验账目", "计算汇总", "保存你的记录"]
            : ["理解目标", "规划步骤", "使用已连接的工具", "交付结果"];
    // 这个任务要用凭据就先铸好（照 Muse：铸一把用一把，任务终态吊销并擦掉明文）。
    // 幂等：上方 existing 分支已返回，重复投递不会重复铸。
    const credentialIds: string[] = [];
    for (const spec of input.credentials ?? []) {
      const { credential } = await mintCredential(this.db, owner, { ...spec, taskId: id });
      credentialIds.push(credential.id);
    }
    const task: AgentTask = {
      id,
      title: input.title ?? input.prompt.slice(0, 90),
      prompt: input.prompt,
      kind: input.kind,
      goalId: input.goalId,
      threadId: input.threadId,
      owner: input.threadId, // Task ownership: track which thread owns this task
      status: held ? "paused" : "queued",
      plan: titles.map((title, i) => ({ id: String(i), title, status: "pending" })),
      evidence: [],
      input: input.input,
      state: {
        connectionId: (await this.workspace.connection(owner))?.id ?? null,
        ...(held && input.kind === "monitor" ? { initializingMonitor: true } : {}),
        // 只放 id：明文不进 state、不进日志（工具用 ctx.secrets.get(id) 现取）
        ...(credentialIds.length ? { credentialIds } : {}),
      },
      createdAt: date(),
      updatedAt: date(),
      attempts: 0,
      leaseId: null,
      leaseUntil: null,
      artifactIds: [],
      ...(parentId ? { parentId } : {}),
    };
    await this.ensure(owner);
    await this.db.insertIfAbsent(owner, "tasks", task);
    const result = (await this.db.get<AgentTask>(owner, "tasks", id)) ?? task;
    result.merged = false;
    return result;
  }
  async control(owner: string, id: string, action: "pause" | "resume" | "cancel" | "retry") {
    const task = await this.getTask(owner, id);
    if (action === "cancel" && task.status === "succeeded")
      throw new AppError("这个任务已完成", 409);
    if (action === "retry" && task.status !== "failed")
      throw new AppError("只有失败的任务可以重试", 409);
    if (action === "resume" && task.status !== "paused")
      throw new AppError("只有已暂停的任务可以继续", 409);
    if (action === "pause" && (terminal.has(task.status) || task.status === "paused")) return task;
    const status =
      action === "cancel"
        ? "cancelled"
        : action === "pause"
          ? "paused"
          : task.actionId
            ? "waiting_approval"
            : "queued";
    if (action === "retry" && task.actionId) {
      const a = await this.db.get<ActionProposal>(owner, "actions", task.actionId);
      if (a && a.status !== "succeeded")
        throw new AppError("重试前先核对这次操作的结果（可能不确定）；核对清楚后请新建任务。", 409);
    }
    const updated = await this.db.compareAndSwap<AgentTask>(
      owner,
      "tasks",
      id,
      { status: task.status, leaseId: task.leaseId ?? null },
      {
        status,
        leaseId: null,
        leaseUntil: null,
        error: null,
        updatedAt: date(),
        result:
          action === "cancel"
            ? "Stopped by you."
            : action === "pause"
              ? "Paused. Resume when you're ready."
              : "",
        ...(task.kind === "monitor" && action === "resume"
          ? { state: { ...task.state, failures: 0, notice: null, resumingMonitor: false } }
          : {}),
      },
    );
    if (!updated) throw new AppError("任务已变更，刷新后重试", 409);
    this.worker.abort(id);
    if (task.kind === "monitor")
      await this.db.compareAndSwap(
        owner,
        "monitors",
        String(task.input.monitorId),
        {},
        {
          status: action === "cancel" ? "stopped" : action === "pause" ? "paused" : "active",
          nextCheckAt: date(),
          // Clearing the error fences out a failure reconcile that read the task before this.
          ...(action === "resume" || action === "retry" ? { error: null } : {}),
        },
      );
    if (action === "cancel" && task.actionId) {
      const proposal = await this.db.get<ActionProposal>(owner, "actions", task.actionId);
      if (proposal?.status === "awaiting_review")
        await this.actions.decide(owner, proposal.id, proposal.hash, "deny");
    }
    await this.db.put(owner, "run-events", {
      id: randomUUID(),
      taskId: id,
      kind: "status",
      date: date(),
      title: `Task ${status}`,
      detail: "由你修改",
    });
    return updated;
  }
  async answer(
    owner: string,
    id: string,
    answer: string,
    fields?: Record<string, string | boolean>,
  ) {
    const task = await this.getTask(owner, id);
    if (task.status !== "waiting_input") throw new AppError("这个任务不在等待输入", 409);
    const next = await this.db.compareAndSwap<AgentTask>(
      owner,
      "tasks",
      id,
      { status: "waiting_input" },
      {
        status: "queued",
        question: null,
        input: { ...task.input, ...(fields ? { fields } : {}) },
        state: { ...task.state, answer },
        updatedAt: date(),
      },
    );
    if (!next) throw new AppError("任务已变更，刷新后重试", 409);
    return next;
  }

  /**
   * 中途改方向：给正在跑/排队/暂停的任务追加一条指令。
   * - 任务不存在 → 404
   * - 任务已终态 → 409
   * - 任务在 waiting_input → 直接走已有的 answer()，返回 { answered: true }
   * - 其余情况：写入独立集合 task-steers，返回 { queued: true }
   * - 记录事件：kind=status，title="收到中途指令"，detail=指令前 80 字
   */
  async steer(owner: string, id: string, text: string): Promise<{ queued: true } | { answered: true }> {
    const task = await this.getTask(owner, id);
    if (terminal.has(task.status)) {
      throw new AppError("任务已结束，无法追加指令", 409);
    }
    if (task.status === "waiting_input") {
      const answered = await this.answer(owner, id, text);
      await this.db.put(owner, "run-events", {
        id: randomUUID(),
        taskId: id,
        date: date(),
        kind: "status",
        title: "收到中途指令",
        detail: text.slice(0, 80),
      });
      return { answered: true };
    }
    const steerRecord = {
      id: randomUUID(),
      taskId: id,
      text,
      createdAt: date(),
      consumed: false,
    };
    await this.db.put(owner, "task-steers", steerRecord);
    await this.db.put(owner, "run-events", {
      id: randomUUID(),
      taskId: id,
      date: date(),
      kind: "status",
      title: "收到中途指令",
      detail: text.slice(0, 80),
    });
    return { queued: true };
  }

  /**
   * 取出未消费的中途指令并标记已消费（compareAndSwap 保证同一条只被取走一次）。
   * 按创建时间排序返回文本数组。
   */
  async takeSteers(owner: string, taskId: string): Promise<string[]> {
    const allSteers = await this.db.list<{ id: string; taskId: string; text: string; createdAt: string; consumed: boolean }>(
      owner,
      "task-steers",
    );
    const pending = allSteers
      .filter((s) => s.taskId === taskId && !s.consumed)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const taken: string[] = [];
    for (const steer of pending) {
      const claimed = await this.db.compareAndSwap(
        owner,
        "task-steers",
        steer.id,
        { consumed: false },
        { consumed: true },
      );
      if (claimed) taken.push(steer.text);
    }
    return taken;
  }
  async createGoal(owner: string, raw: unknown, id?: string) {
    const input = goalInputSchema.parse(raw);
    const goal: Goal = {
      id: id ?? randomUUID(),
      title: input.title,
      description: input.description,
      category: input.category,
      status: "active",
      milestones: input.milestones.map((title) => ({ id: randomUUID(), title, done: false })),
      createdAt: date(),
    };
    await this.db.insertIfAbsent(owner, "goals", goal);
    return (await this.db.get<Goal>(owner, "goals", goal.id)) ?? goal;
  }
  async updateGoal(
    owner: string,
    id: string,
    patch: { status?: Goal["status"]; milestones?: Goal["milestones"] },
  ) {
    const goal = await this.db.get<Goal>(owner, "goals", id);
    if (!goal) throw new AppError("找不到这个目标", 404);
    const saved = await this.db.put(owner, "goals", { ...goal, ...patch });
    if (patch.status === "paused")
      for (const task of await this.db.list<AgentTask>(owner, "tasks"))
        if (task.goalId === id && !terminal.has(task.status) && task.status !== "paused")
          await this.control(owner, task.id, "pause");
    return saved;
  }
  async createMonitor(owner: string, raw: unknown, idempotencyKey?: string) {
    const input = monitorInputSchema.parse(raw);
    const url = new URL(input.url);
    if (url.protocol === "sample:" && this.config.mode !== "sample")
      throw new AppError("示例来源在真实工作区中不可用", 422);
    if (!["https:", "http:", "sample:"].includes(url.protocol) || url.username || url.password)
      throw new AppError("请使用公开的 HTTP(S) 页面", 422);
    if (url.protocol === "sample:" && input.url !== "sample://availability")
      throw new AppError("未知的示例来源", 422);
    const id = idempotencyKey ? hash(`monitor:${idempotencyKey}`) : randomUUID();
    const existing = await this.db.get<Monitor>(owner, "monitors", id);
    if (existing) {
      await this.activateMonitor(owner, existing);
      return existing;
    }
    const task = await this.createTask(
      owner,
      {
        kind: "monitor",
        title: input.title,
        prompt: `Watch ${input.url} for ${input.condition}${input.value ? `: ${input.value}` : ""}`,
        input: { monitorId: id },
      },
      `monitor:${id}`,
      true,
    );
    const monitor: Monitor = {
      id,
      taskId: task.id,
      ...input,
      status: "active",
      nextCheckAt: date(),
      checks: 0,
    };
    await this.db.insertIfAbsent(owner, "monitors", monitor);
    await this.activateMonitor(owner, monitor);
    return monitor;
  }
  private async activateMonitor(owner: string, monitor: Monitor) {
    if (monitor.status !== "active") return null;
    const task = await this.getTask(owner, monitor.taskId);
    if (task.status !== "paused") return null;
    if (task.state.resumingMonitor)
      return this.db.compareAndSwap(
        owner,
        "tasks",
        task.id,
        { status: "paused", state: { resumingMonitor: true } },
        {
          status: "queued",
          nextRunAt: date(),
          leaseId: null,
          leaseUntil: null,
          error: null,
          state: { ...task.state, resumingMonitor: false, failures: 0, notice: null },
        },
      );
    if (!task.state.initializingMonitor) return null;
    return this.db.compareAndSwap(
      owner,
      "tasks",
      task.id,
      { status: "paused", attempts: 0, state: { initializingMonitor: true } },
      {
        status: "queued",
        state: { ...task.state, initializingMonitor: false },
      },
    );
  }
  async controlMonitor(owner: string, id: string, action: "pause" | "resume" | "stop" | "check") {
    const monitor = await this.db.get<Monitor>(owner, "monitors", id);
    if (!monitor) throw new AppError("找不到这个监控", 404);
    if (monitor.status === "stopped" && action !== "stop")
      throw new AppError("要重启这个已停止的监控，请新建一个监控", 409);
    if (action === "pause" || action === "stop") {
      const status = action === "pause" ? "paused" : "stopped";
      const saved = await this.db.put(owner, "monitors", {
        ...monitor,
        status,
        nextCheckAt: date(),
      });
      const task = await this.getTask(owner, monitor.taskId);
      await this.control(owner, task.id, action === "pause" ? "pause" : "cancel");
      return saved;
    }
    let monitorStatus = monitor.status;
    for (let attempt = 0; attempt < 2; attempt++) {
      const task = await this.getTask(owner, monitor.taskId);
      if (task.status === "cancelled") break;
      if (task.status === "paused") {
        // Mark the paused task before activating the monitor so no worker can claim it in between.
        const marked = await this.db.compareAndSwap(
          owner,
          "tasks",
          task.id,
          { status: "paused", leaseId: task.leaseId ?? null },
          { state: { ...task.state, resumingMonitor: true } },
        );
        if (!marked) break;
        const activated = await this.db.compareAndSwap<Monitor>(
          owner,
          "monitors",
          id,
          { status: monitor.status },
          { status: "active", nextCheckAt: date(), error: null },
        );
        const saved = activated ?? (await this.db.get<Monitor>(owner, "monitors", id));
        if (saved?.status === "active" && (await this.activateMonitor(owner, saved))) return saved;
        const unmarked = await this.db.compareAndSwap(
          owner,
          "tasks",
          task.id,
          { status: "paused", state: { resumingMonitor: true } },
          { state: { ...task.state, resumingMonitor: false } },
        );
        // Another request or maintenance may have finished this resume first.
        if (!unmarked && saved?.status === "active") {
          const latest = await this.getTask(owner, task.id);
          if (["queued", "running", "scheduled"].includes(latest.status)) return saved;
        }
        if (activated)
          await this.db.compareAndSwap(
            owner,
            "monitors",
            id,
            { status: "active" },
            { status: monitor.status, error: monitor.error ?? null },
          );
        break;
      }
      // Only activate the monitor we read, so a concurrent stop is never undone.
      const saved = await this.db.compareAndSwap<Monitor>(
        owner,
        "monitors",
        id,
        { status: monitorStatus },
        { status: "active", nextCheckAt: date() },
      );
      if (!saved) break;
      monitorStatus = "active";
      this.worker.abort(task.id);
      const queued = await this.db.compareAndSwap(
        owner,
        "tasks",
        task.id,
        // updatedAt fences out a whole run finishing in between, which would move the baseline.
        { status: task.status, leaseId: task.leaseId ?? null, updatedAt: task.updatedAt },
        {
          status: "queued",
          nextRunAt: date(),
          leaseId: null,
          leaseUntil: null,
          error: null,
          state: { ...task.state, failures: 0, notice: null },
        },
      );
      if (queued) return saved;
    }
    throw new AppError("更新时监控已变更，请重试。", 409);
  }
  /**
   * 照 Muse 给生成出来的灵感补上"卡片该有的东西"：可勾选条目（IdeaCardItem）、
   * 角标（badges）、以及"做出来会得到什么"（buildSummary）。
   * Muse 那边这些是服务端下发的（IdeaCardPresentationJson），我们同样由服务端定，客户端只画。
   */
  private enrichIdea(idea: Idea): Idea {
    const byKind: Record<string, Pick<Idea, "items" | "badges" | "buildSummary">> = {
      document: {
        badges: ["来自邮件", "需要你确认"],
        buildSummary: "会得到一份填好的 PDF，外加一封待你确认的回复草稿。",
        items: [
          {
            id: "fill",
            kind: "document",
            title: "把表填好",
            summary: "按邮件里的要求逐项填，缺的信息先问你",
            buildSummary: "填好的 PDF",
            selectable: true,
            selected: true,
          },
          {
            id: "reply",
            kind: "reply",
            title: "拟一封回复",
            summary: "写好但不发，等你确认",
            buildSummary: "回复草稿",
            selectable: true,
            selected: true,
          },
        ],
      },
      agent: {
        badges: ["来自邮件"],
        buildSummary: "会得到一条明确的下步建议 + 一封待你确认的回复。",
        items: [
          {
            id: "calendar",
            kind: "check",
            title: "查我的日历",
            summary: "看那段时间有没有冲突",
            buildSummary: "可用时段",
            selectable: true,
            selected: true,
          },
          {
            id: "reply",
            kind: "reply",
            title: "拟一封回复",
            summary: "给出两三个可选时间，等你确认",
            buildSummary: "回复草稿",
            selectable: true,
            selected: true,
          },
        ],
      },
      plan: {
        badges: ["来自目标"],
        buildSummary: "会得到一份可执行的计划（里程碑 + 每一步的验收标准）。",
        items: [
          {
            id: "milestones",
            kind: "plan",
            title: "拆出里程碑",
            summary: "把目标拆成 3–6 个能验收的里程碑",
            buildSummary: "里程碑清单",
            selectable: true,
            selected: true,
          },
        ],
      },
    };
    const extra = byKind[idea.kind];
    return extra ? { ...idea, ...extra } : idea;
  }

  /**
   * 照 Muse 的 `SeededIdeaDetail{detail, isExecutable}`：**没有任何来源时也给几张能立刻做的事**，
   * 而不是让界面空着（用户真实反馈就是"点了也没反应"，因为一个应用都没连）。
   * 种子灵感不需要外部来源，全部可直接执行；一旦有真实来源就不再展示（避免混淆）。
   */
  private seededIdeas(): Idea[] {
    const at = date();
    const seeds: Array<Omit<Idea, "id" | "createdAt" | "status">> = [
      {
        title: "帮我盯一个网页，变了就告诉我",
        reason:
          "你现在还没连接邮箱或日历，所以我先给能立刻做的事。告诉我盯哪个页面，我每天替你看一次。",
        prompt: "帮我盯一个网页的变化。先问我盯哪个网址、关心页面上的哪部分，然后建立监控。",
        kind: "monitor",
        input: {},
        seeded: true,
        badges: ["种子灵感", "可直接执行"],
        buildSummary: "会建立一个定时监控，页面一变就通知你。",
        evidence: [],
      },
      {
        title: "给一个话题做调研，写成一份报告",
        reason: "没有来源也能做：我会去搜、去读，然后把结论整理成一份带出处的报告。",
        prompt: "围绕我给的话题做一次调研，用中文写成一份带来源链接的报告，存成文件给我。",
        kind: "agent",
        input: {},
        seeded: true,
        badges: ["种子灵感", "可直接执行"],
        buildSummary: "会得到一份带出处的中文报告（并保存成文件）。",
        evidence: [],
      },
      {
        title: "把一堆零散的事排出优先级",
        reason: "没有来源也能做：把你要做的事丢给我，我按紧急/重要排一遍并给出今天先做的三件。",
        prompt:
          "我接下来会给你一堆要做的事，请你排出优先级，并告诉我今天最该先做的三件。先问我有哪些事。",
        kind: "plan",
        input: {},
        seeded: true,
        badges: ["种子灵感", "可直接执行"],
        buildSummary: "会得到一份排好序的清单 + 今天先做的三件事。",
        evidence: [],
      },
    ];
    return seeds.map((seed) => ({
      ...seed,
      id: hash(`seed:${seed.title}`),
      status: "new" as const,
      createdAt: at,
    }));
  }

  /**
   * 按**当前**模板重写一条灵感的文案（恢复/重新处理时用）。
   * 灵感 id 是按来源内容哈希的：来源过期后即使模板改了也不会再生成，
   * 存量记录就会一直挂着旧文案（实测：模板已中文化，界面上还是英文标题）。
   * 只用记录里已有的信息（evidence 的标题就是来源标题）重写；重写不出来就原样返回。
   */
  private renderIdeaText(idea: Idea): Idea {
    const source = idea.evidence?.[0]?.title?.trim();
    if (!source) return idea;
    const byKind: Record<string, { title: string; reason: string; prompt: string }> = {
      document: {
        title: `我可以帮你处理「${source}」`,
        reason: "对方发来一份可能需要你处理的文档。我可以先处理好，并拟一份回复给你过目。",
        prompt: `帮我填好「${source}」这份 PDF，并拟一份回复供我确认。`,
      },
      agent: {
        title: `我可以帮你对接「${source}」`,
        reason: "对方提到了见面的事。我可以查一下你的日历，并拟一份回复给你过目。",
        prompt: `看一下邮件「${source}」，查我的日历，给出下一步建议。缺偏好就先问我，再拟回复。`,
      },
      plan: {
        title: `给「${source}」做个计划吧`,
        reason: "这个目标还没有任何里程碑。一份具体的计划能让它有下一步。",
        prompt: `为「${source}」制定一份可执行的计划。`,
      },
    };
    const text = byKind[idea.kind];
    return text ? { ...idea, ...text } : idea;
  }

  /**
   * 写一条灵感：没有就插入；**已有但仍未处理**（status=new）就刷新文案。
   * 灵感 id 是按来源内容哈希出来的，文案改了（比如本地化）之后如果只 insertIfAbsent，
   * 老记录会一直挂着旧文案 —— 实测就撞到过：模板已中文化，界面上还是英文标题。
   */
  private async upsertIdea(owner: string, raw: Idea) {
    const idea = this.enrichIdea(raw);
    const existing = await this.db.get<Idea>(owner, "ideas", idea.id);
    if (!existing) return this.db.insertIfAbsent(owner, "ideas", idea);
    if (existing.status !== "new") return existing;
    return (
      (await this.db.compareAndSwap<Idea>(
        owner,
        "ideas",
        idea.id,
        { status: "new" },
        {
          title: idea.title,
          reason: idea.reason,
          prompt: idea.prompt,
          items: idea.items,
          badges: idea.badges,
          buildSummary: idea.buildSummary,
        },
      )) ?? existing
    );
  }

  async refreshIdeas(owner: string) {
    const w = await this.workspace.snapshot(owner);
    const sentIds = new Set(
      w.mail.filter((mail) => /^Sent\b/i.test(mail.label)).map((mail) => mail.id),
    );
    const completedSources = new Set(
      (await this.db.list<AgentTask>(owner, "tasks"))
        .filter((task) => task.status === "succeeded" && typeof task.input.messageId === "string")
        .map((task) => `${task.kind}:${task.input.messageId}`),
    );
    const obsolete = (kind: AgentTask["kind"], messageId: unknown) =>
      typeof messageId === "string" &&
      (sentIds.has(messageId) || completedSources.has(`${kind}:${messageId}`));
    // Retire earlier suggestions as well as preventing new duplicates. A concurrent
    // acceptance wins its own compare-and-swap and is never overwritten here.
    for (const idea of await this.db.list<Idea>(owner, "ideas"))
      if (idea.status === "new" && obsolete(idea.kind, idea.input.messageId))
        await this.db.compareAndSwap(
          owner,
          "ideas",
          idea.id,
          { status: "new" },
          { status: "dismissed" },
        );
    for (const mail of w.mail
      .filter(
        (m) =>
          !obsolete("document", m.id) &&
          m.attachments.length &&
          /form|permission|complete|fill|sign/i.test(`${m.subject} ${m.body}`),
      )
      .slice(0, 5)) {
      const id = hash(`document:${mail.id}:${mail.body}`);
      const idea: Idea = {
        id,
        title: `我可以帮你处理「${mail.subject}」`,
        reason: `${mail.sender} 发来一份可能需要你处理的文档。我可以先处理好，并拟一份回复给你过目。`,
        evidence: [this.mailEvidence(mail)],
        prompt: `帮我填好「${mail.subject}」这份 PDF，并拟一份回复供我确认。`,
        kind: "document",
        input: { messageId: mail.id },
        status: "new",
        createdAt: date(),
      };
      await this.upsertIdea(owner, idea);
    }
    for (const mail of w.mail
      .filter(
        (m) =>
          !obsolete("agent", m.id) &&
          /coffee|meet|available|schedule/i.test(`${m.subject} ${m.body}`),
      )
      .slice(0, 5)) {
      await this.upsertIdea(owner, {
        id: hash(`coordination:${mail.id}`),
        title: `我可以帮你对接「${mail.subject}」`,
        reason: `${mail.sender} 提到了见面的事。我可以查一下你的日历，并拟一份回复给你过目。`,
        evidence: [this.mailEvidence(mail)],
        prompt: `看一下邮件「${mail.subject}」，查我的日历，给出下一步建议。缺偏好就先问我，再拟回复。`,
        kind: "agent",
        input: { messageId: mail.id },
        status: "new",
        createdAt: date(),
      } satisfies Idea);
    }
    for (const goal of await this.db.list<Goal>(owner, "goals"))
      if (goal.status === "active" && !goal.milestones.length) {
        const id = hash(`goal:${goal.id}:${goal.description}`);
        await this.upsertIdea(owner, {
          id,
          title: `给「${goal.title}」做个计划吧`,
          reason: "这个目标还没有任何里程碑。一份具体的计划能让它有下一步。",
          evidence: [{ id: goal.id, kind: "user", title: goal.title, excerpt: goal.description }],
          prompt: `为「${goal.title}」制定一份可执行的计划。${goal.description}`,
          kind: "plan",
          input: { goalId: goal.id },
          status: "new",
          createdAt: date(),
        } satisfies Idea);
      }
    // 日程前 48 小时：把「要不要提前准备」变成一张可执行的卡片。
    // Muse 的灵感卡从连接器长出来（connectionIds），我们从日历长。
    const nowMs = Date.now();
    const when = (iso: string) =>
      new Date(iso).toLocaleString("zh-CN", {
        timeZone: "Asia/Shanghai",
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    const soon = (w.events ?? [])
      .filter((event) => {
        const start = Date.parse(event.start);
        return Number.isFinite(start) && start > nowMs && start < nowMs + 48 * 3600_000;
      })
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
      .slice(0, 3);
    for (const event of soon) {
      await this.upsertIdea(owner, {
        id: hash(`prep:${event.id}:${event.start}`),
        title: `「${event.title}」之前，我可以先备好材料`,
        reason: `${when(event.start)} 有日程。我可以翻一遍相关邮件和资料，列一份准备清单，缺的信息先问你。`,
        evidence: [
          {
            id: event.id,
            kind: "user",
            title: event.title,
            excerpt: `${when(event.start)}${event.location ? ` · ${event.location}` : ""}`,
          },
        ],
        prompt: `为即将到来的日程「${event.title}」（${when(event.start)} 开始${
          event.location ? `，地点 ${event.location}` : ""
        }）做准备：翻相关邮件和资料，列一份准备清单；缺的关键信息先问我。`,
        kind: "agent",
        input: { eventId: event.id },
        status: "new",
        createdAt: date(),
      } satisfies Idea);
    }

    // 任务与聊天里长出来的灵感。Muse 的灵感卡从连接器（connectionIds）长，
    // 我们再加上「你自己反复做过/问过的事」——那才是这个账号真正的上下文。
    const recentTasks = await this.db.list<AgentTask>(owner, "tasks");
    for (const routine of findRecurringTaskKinds(recentTasks, nowMs).slice(0, 2)) {
      const sample = routine.titles[0] || routine.kind;
      await this.upsertIdea(owner, {
        id: hash(`routine:${routine.kind}:${routine.count}`),
        title: `「${sample.slice(0, 16)}」这类事，做成常规吧`,
        reason: `过去一周同类任务跑了 ${routine.count} 次。设成定时任务或技能后，不用每次重新交代。`,
        evidence: routine.titles.map((title, index) => ({
          id: `task-${routine.kind}-${index}`,
          kind: "user" as const,
          title: title || "已完成的任务",
          excerpt: "这是你最近派过的同类任务",
        })),
        prompt: `把这件反复做的事固化成常规：先总结我最近几次的要求，再给出定时任务或技能的具体做法，缺的偏好先问我。`,
        kind: routine.kind as Idea["kind"],
        input: { routine: routine.kind },
        status: "new",
        createdAt: date(),
      } satisfies Idea);
    }

    // 最近 200 条聊天：反复问的领域 → 建议变成固定汇报。
    const conversations = await this.db.list<{ id: string; messages?: ChatMessageLike[] }>(
      owner,
      "conversations",
    );
    const chatMessages = conversations.flatMap((conversation) => conversation.messages ?? []).slice(-200);
    for (const intent of findRecurringIntents(chatMessages).slice(0, 2)) {
      await this.upsertIdea(owner, {
        id: hash(`intent:${intent.key}`),
        title: `「${intent.label}」你最近问了 ${intent.count} 次，要不要固定下来`,
        reason: `聊天里反复出现${intent.label}相关的问题。可以做成每天固定的汇报，省得每次再问。`,
        evidence: [
          {
            id: `chat-${intent.key}`,
            kind: "user" as const,
            title: `${intent.label}相关的问题`,
            excerpt: intent.sample.slice(0, 80),
          },
        ],
        prompt: `把「${intent.label}」做成常规：每天固定时间整理一次要点发我，时间你定，缺的偏好先问我。`,
        kind: "monitor",
        input: { intent: intent.key },
        status: "new",
        createdAt: date(),
      } satisfies Idea);
    }

    // 说过「每天/提醒我」但没落成任务的句子 → 建议设成提醒。
    for (const text of findSchedulingCandidates(chatMessages)) {
      await this.upsertIdea(owner, {
        id: hash(`schedule:${text}`),
        title: `你提过「${text.slice(0, 18)}」，要不要设成提醒`,
        reason: "这句话里有时间或频次的意图，但还没有对应的提醒或定时任务。",
        evidence: [{ id: `chat-schedule-${hash(text).slice(0, 8)}`, kind: "user" as const, title: "你说过的话", excerpt: text.slice(0, 80) }],
        prompt: `把我说的「${text.slice(0, 40)}」设成提醒或定时任务，具体时间和频率先跟我确认。`,
        kind: "agent",
        input: { scheduling: text.slice(0, 40) },
        status: "new",
        createdAt: date(),
      } satisfies Idea);
    }

    // 目标停了一周：目标页只有里程碑，停着没人发现。给一张「接着推」的卡片。
    const allTasksForGoal = await this.db.list<AgentTask>(owner, "tasks");
    for (const goal of await this.db.list<Goal>(owner, "goals")) {
      if (goal.status !== "active") continue;
      const touched = allTasksForGoal
        .filter((task) => task.goalId === goal.id)
        .map((task) => Date.parse(task.updatedAt))
        .filter((value) => Number.isFinite(value));
      const last = touched.length ? Math.max(...touched) : Date.parse(goal.createdAt);
      if (!Number.isFinite(last) || nowMs - last < 7 * 86400_000) continue;
      const days = Math.round((nowMs - last) / 86400_000);
      await this.upsertIdea(owner, {
        id: hash(`stalled:${goal.id}:${new Date(last).toISOString().slice(0, 10)}`),
        title: `「${goal.title}」停了 ${days} 天，接着推？`,
        reason: "这个目标一周没有新动作。我可以先看它卡在哪，再给你一个具体的下一步。",
        evidence: [{ id: goal.id, kind: "user", title: goal.title, excerpt: goal.description }],
        prompt: `目标「${goal.title}」已经 ${days} 天没有推进。看一下现有任务和里程碑，判断卡在哪，给出一个具体的下一步并直接开始做；需要我拍板的地方先问我。`,
        kind: "agent",
        input: { goalId: goal.id },
        status: "new",
        createdAt: date(),
      } satisfies Idea);
    }

    // 反馈回流（照 Muse 的 IdeaFeedback）：用户点过踩的方向不再推荐；
    // 点过赞的不动 —— 那是他自己认可过的，别替他撤。
    const rated = await this.db.list<Idea>(owner, "ideas");
    const disliked = new Set(
      rated.filter((idea) => idea.feedback === "down").map((idea) => idea.kind),
    );
    if (disliked.size)
      for (const idea of rated)
        if (idea.status === "new" && idea.feedback !== "up" && disliked.has(idea.kind))
          await this.db.compareAndSwap(
            owner,
            "ideas",
            idea.id,
            { status: "new" },
            { status: "dismissed" },
          );
    // 回填：存量灵感可能是在补 items/badges/buildSummary 之前生成的，
    // 来源过期就不会再走生成路径，于是永远缺这些字段（实测就撞到了）。
    for (const idea of await this.db.list<Idea>(owner, "ideas"))
      if (idea.status === "new" && !idea.seeded && (!idea.items || !idea.buildSummary))
        // 文案也一起按当前模板重写：存量记录可能是本地化之前生成的，
        // 界面上就会中英混杂（实测截图里那条理由还是英文）
        await this.upsertIdea(owner, this.renderIdeaText(idea));
    // 照 Muse 的种子灵感：一个真实来源都没有（或都被处理过）时，给几张能立刻做的，
    // 而不是让界面空着 ——"点了也没反应"就是这么来的
    const current = await this.db.list<Idea>(owner, "ideas");
    const hasReal = current.some(
      (idea) => idea.status === "new" && !idea.seeded && idea.feedback !== "down",
    );
    if (!hasReal) for (const seed of this.seededIdeas()) await this.upsertIdea(owner, seed);
    await this.ensure(owner);
    await this.db.compareAndSwap(owner, "agent-settings", "identity", {}, { lastIdeasAt: date() });
    return this.db.list<Idea>(owner, "ideas");
  }
  /** 铸一把任务级短时凭据（照 Muse 的 LinkDeviceTokenMinter.mintDeviceTokens）。 */
  async mintCredential(
    owner: string,
    input: {
      label: string;
      kind: "git" | "api" | "ssh";
      scopes?: string[];
      ttlMs?: number;
      taskId?: string;
    },
  ) {
    const { credential, secret } = await mintCredential(this.db, owner, input);
    // 明文只在铸的这一刻返回一次；库里存着供工具取用，接口此后只回后 6 位
    return { ...credential, secret, secretTail: `…${secret.slice(-6)}` };
  }
  async listCredentials(owner: string) {
    await sweepExpired(this.db, owner);
    return listCredentials(this.db, owner);
  }
  async revokeCredential(
    owner: string,
    id: string,
    reason: "manual" | "task_finished" | "expired" = "manual",
  ) {
    return revokeCredential(this.db, owner, id, reason);
  }

  /**
   * 照 Muse 的 `IdeaCardExecuteRequestJson{itemIds, mode}` → `IdeaCardExecuteResult`
   * 一条灵感可以只做其中几件：勾选的条目会被记下来（isSelected），并作为任务的限定范围。
   */
  async executeIdea(owner: string, id: string, itemIds?: string[], mode?: string) {
    const idea = await this.db.get<Idea>(owner, "ideas", id);
    if (!idea) throw new AppError("找不到这条灵感", 404);
    const all = idea.items ?? [];
    const picked = all.filter((item) =>
      itemIds?.length ? itemIds.includes(item.id) : item.selected !== false,
    );
    if (all.length)
      await this.db.compareAndSwap<Idea>(
        owner,
        "ideas",
        id,
        {},
        {
          items: all.map((item) => ({
            ...item,
            selected: picked.some((chosen) => chosen.id === item.id),
          })),
          mode,
        },
      );
    const scope = picked.length
      ? `\n\n这次只做这几件：${picked.map((item) => item.title).join("、")}。`
      : "";
    return this.decideIdea(owner, id, "accept", `${idea.prompt}${scope}`);
  }

  /**
   * 一条时间线（照 Muse 的 ActivityScreen：任务、审批、产物按时间合成一条流）。
   * 以前这三样分散在动态页、审批页、文件页，想看「今天到底发生了什么」得跳三处。
   */
  async timeline(owner: string, options: { limit?: number; before?: string } = {}) {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const before = options.before ? Date.parse(options.before) : Number.POSITIVE_INFINITY;
    const [tasks, approvals, artifacts] = await Promise.all([
      this.db.list<AgentTask>(owner, "tasks"),
      getApprovalService()?.list(owner, { status: "all", limit: 200 }) ?? Promise.resolve([]),
      this.db.list<{ id: string; title?: string; kind?: string; createdAt?: string }>(
        owner,
        "agent-artifacts",
      ),
    ]);
    const events: {
      id: string;
      at: string;
      kind: "task" | "approval" | "artifact";
      title: string;
      detail?: string;
      status?: string;
      refId: string;
    }[] = [];
    for (const task of tasks) {
      const at = task.updatedAt || task.createdAt;
      if (!at || Date.parse(at) >= before) continue;
      events.push({
        id: `task:${task.id}:${at}`,
        at,
        kind: "task",
        title: task.title,
        detail: (task.result || task.error || task.lastStep?.title || "").slice(0, 120),
        status: task.status,
        refId: task.id,
      });
    }
    for (const approval of approvals) {
      const at = approval.decidedAt || approval.requestedAt;
      if (!at || Date.parse(at) >= before) continue;
      events.push({
        id: `approval:${approval.id}`,
        at,
        kind: "approval",
        title: approval.tool,
        detail: approval.reason ?? "",
        status: approval.status,
        refId: approval.id,
      });
    }
    for (const artifact of artifacts) {
      const at = artifact.createdAt;
      if (!at || Date.parse(at) >= before) continue;
      events.push({
        id: `artifact:${artifact.id}`,
        at,
        kind: "artifact",
        title: artifact.title || "产物",
        detail: artifact.kind ?? "",
        refId: artifact.id,
      });
    }
    events.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const page = events.slice(0, limit);
    return {
      events: page,
      nextBefore: events.length > limit ? page[page.length - 1]?.at : null,
    };
  }

  /** 分页取灵感（照 Muse 的 IdeaCardsPaginationJson：feed 是分页的）。 */
  async ideasPage(owner: string, limit = 20, offset = 0) {
    const all = await this.db.list<Idea>(owner, "ideas");
    const ordered = all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return {
      ideas: ordered.slice(offset, offset + limit),
      total: ordered.length,
      hasMore: offset + limit < ordered.length,
    };
  }

  /**
   * 记录用户对一条灵感的反馈（Muse: IdeaFeedback{UP, DOWN}）。
   * 只是打分，不改状态 —— 卡片仍留在列表里，用户可以接着接受或忽略。
   */
  async rateIdea(owner: string, id: string, value: "up" | "down") {
    const idea = await this.db.get<Idea>(owner, "ideas", id);
    if (!idea) throw new AppError("找不到这条灵感", 404);
    return (
      (await this.db.compareAndSwap<Idea>(owner, "ideas", id, {}, { feedback: value })) ?? idea
    );
  }

  async decideIdea(
    owner: string,
    id: string,
    action: "accept" | "dismiss" | "restore",
    prompt?: string,
  ) {
    let idea = await this.db.get<Idea>(owner, "ideas", id);
    if (!idea) throw new AppError("找不到这条灵感", 404);
    // 撤销忽略：把被忽略的那条放回"待处理"（灵感按来源去重，只有这一条路能让它重新出现）
    if (action === "restore") {
      // 顺手按当前模板重写文案：存量记录可能还挂着旧版（甚至旧语言）的措辞
      const fresh = this.renderIdeaText(idea);
      return (
        (await this.db.compareAndSwap<Idea>(
          owner,
          "ideas",
          id,
          { status: "dismissed" },
          { status: "new", title: fresh.title, reason: fresh.reason, prompt: fresh.prompt },
        )) ?? idea
      );
    }
    if (idea.status === "dismissed" || (idea.status === "accepted" && action === "dismiss"))
      return idea;
    if (action === "dismiss")
      return this.db.compareAndSwap<Idea>(
        owner,
        "ideas",
        id,
        { status: "new" },
        { status: "dismissed" },
      );
    if (idea.status === "new") {
      const claimed = await this.db.compareAndSwap<Idea>(
        owner,
        "ideas",
        id,
        { status: "new" },
        {
          status: "accepted",
          taskId: hash(`task:idea:${id}`),
          prompt: prompt ?? idea.prompt,
        },
      );
      idea = claimed ?? (await this.db.get<Idea>(owner, "ideas", id));
      if (idea?.status !== "accepted") return idea;
    }
    const goal = await this.createGoal(
      owner,
      { title: idea.title, description: idea.reason },
      hash(`idea-goal:${id}`),
    );
    const task = await this.createTask(
      owner,
      {
        title: idea.title,
        prompt: idea.prompt,
        kind: idea.kind,
        input: idea.input,
        goalId: goal.id,
      },
      `idea:${id}`,
    );
    // 照 Muse 的 IdeaCardsViewerStateJson.hasBuiltIdea
    await this.db.compareAndSwap<Idea>(owner, "ideas", id, {}, { builtAt: date() });
    await this.db.compareAndSwap(
      owner,
      "ideas",
      id,
      { status: "new" },
      { status: "accepted", taskId: task.id },
    );
    return this.db.get<Idea>(owner, "ideas", id);
  }
  async notify(owner: string, title: string, body: string, taskId?: string, key?: string) {
    const value: AgentNotification = {
      id: key ? hash(key) : randomUUID(),
      taskId,
      title,
      body,
      createdAt: date(),
      read: false,
    };
    await this.db.insertIfAbsent(owner, "notifications", value);
  }
  mailEvidence(mail: Mail): Evidence {
    return { id: mail.id, kind: "mail", title: mail.subject, excerpt: mail.body.slice(0, 400) };
  }
  async artifact(
    owner: string,
    task: AgentTask,
    kind: AgentArtifact["kind"],
    title: string,
    summary: string,
    data: Record<string, unknown>,
    key: string = kind,
  ) {
    const value: AgentArtifact = {
      id: hash(`${task.id}:${key}`),
      taskId: task.id,
      kind,
      title,
      summary,
      data,
      createdAt: date(),
    };
    await this.db.put(owner, "agent-artifacts", value);
    return value;
  }
  async prepare(
    owner: string,
    task: AgentTask,
    input: ProposalInput,
    key: string,
    context: TaskContext,
  ) {
    await context.guard();
    const connection = await this.workspace.connection(owner);
    if (connection?.id !== task.state.connectionId)
      throw new AppError("任务执行期间 Google 连接变了，请用当前账号新建任务。", 409);
    const proposal = await this.actions.propose(
      owner,
      input,
      `${task.id}:${key}`,
      task.id,
      task.threadId,
    );
    if (proposal.status === "succeeded") return proposal;
    if (proposal.status !== "awaiting_review" && proposal.status !== "executing")
      throw new AppError(
        `Reviewed action ${proposal.status}: ${proposal.error ?? "No further action was taken"}`,
        409,
      );
    try {
      await context.checkpoint({ actionId: proposal.id });
    } catch (error) {
      if (proposal.status === "awaiting_review")
        await this.actions.decide(owner, proposal.id, proposal.hash, "deny");
      throw error;
    }
    if (proposal.status === "awaiting_review")
      await context.event(
        "approval",
        proposal.title,
        `Review prepared for ${proposal.account ?? "the connected account"}`,
      );
    return proposal;
  }
  private async execute(
    owner: string,
    task: AgentTask,
    context: TaskContext,
  ): Promise<Partial<AgentTask>> {
    await context.event("status", task.attempts === 1 ? "开始工作" : "继续工作", task.prompt);
    if (task.actionId) {
      const action = await this.db.get<ActionProposal>(owner, "actions", task.actionId);
      if (!action) throw new Error("找不到关联的复核");
      if (action.status === "succeeded") {
        await context.event("result", "已批准的操作已完成", action.result);
        if (task.kind === "document")
          return this.finish(task, context, action.result ?? "Reply completed");
        task = await context.checkpoint({
          state: { ...task.state, approvalResult: action.result },
          actionId: null,
        });
      } else if (action.status !== "awaiting_review" && action.status !== "executing")
        throw new Error(
          `Reviewed action ${action.status}: ${action.error ?? "No further action was taken"}`,
        );
      else return { status: "waiting_approval" };
    }
    if (task.kind === "document") return this.document(owner, task, context);
    if (task.kind === "monitor") {
      try {
        return await this.observe(owner, task, context);
      } catch (error) {
        if (error instanceof LostLeaseError || context.signal.aborted) throw error;
        await context.guard();
        const failures = Number(task.state.failures ?? 0) + 1;
        // Each streak of failures (after a success or a resume) gets its own alerts.
        const failureStreak = Number(task.state.failureStreak ?? 0) + (failures === 1 ? 1 : 0);
        const detail = error instanceof Error ? error.message : "页面检查失败";
        const nextCheckAt = new Date(
          Date.now() + Math.min(60, 2 ** failures) * 60000,
        ).toISOString();
        await this.db.compareAndSwap(
          owner,
          "monitors",
          String(task.input.monitorId),
          { status: "active" },
          { error: detail, nextCheckAt },
        );
        await context.event(
          "error",
          failures >= 5 ? "Watch paused after repeated failures" : "Check failed; retry scheduled",
          detail,
        );
        return {
          status: failures >= 5 ? "paused" : "scheduled",
          error: detail,
          nextRunAt: nextCheckAt,
          state: {
            ...task.state,
            failures,
            resumingMonitor: false,
            failureStreak,
            notice: {
              title: "监控需要处理",
              body: detail,
              key: `watch-error:${task.id}:${failureStreak}:${failures >= 5 ? "paused" : "retry"}`,
            },
          },
        };
      }
    }
    if (task.kind === "finance") {
      await context.event("step", "正在分析导入的账目");
      const csv = z.string().parse(task.input.csv);
      const data = analyzeSpending(csv);
      const artifact = await this.artifact(
        owner,
        task,
        "finance",
        "Spending tracker",
        `${data.count} transactions · ${data.spending.toFixed(2)} spent`,
        data,
      );
      task = await context.checkpoint({
        artifactIds: [artifact.id],
        evidence: [
          {
            id: task.id,
            kind: "user",
            title: "你的交易 CSV",
            excerpt: `${data.count} rows; ${data.period.from} through ${data.period.to}`,
          },
        ],
      });
      return this.finish(task, context, artifact.summary);
    }
    return executeModelTask(this, owner, task, context);
  }
  async finish(task: AgentTask, context: TaskContext, result: string) {
    await context.guard();
    await context.event("result", "工作已完成", result);
    return {
      status: "succeeded" as const,
      result,
      plan: task.plan.map((s) => ({ ...s, status: "succeeded" as const })),
    };
  }
  /**
   * 把沙箱工作区里的文本文件转成 agent artifact（kind=file），返回转换个数。
   * 失败只记日志：收尾环节不能把任务从 succeeded 变成 failed。
   */
  private async salvageSandboxFiles(
    owner: string,
    task: AgentTask,
    root: string,
    sandboxId: string,
  ): Promise<number> {
    try {
      const files = await collectSalvageable(join(root, sandboxId, "workspace"));
      if (!files.length) return 0;
      const ids: string[] = [];
      for (const file of files) {
        const artifact = await this.artifact(
          owner,
          task,
          "file" as AgentArtifact["kind"],
          file.path,
          `${file.bytes} 字节 · 任务产出`,
          file.base64
            ? { path: file.path, base64: file.base64, mime: file.mime, bytes: file.bytes }
            : { path: file.path, content: file.content, bytes: file.bytes },
          `file:${file.path}`,
        );
        ids.push(artifact.id);
      }
      await this.db.compareAndSwap(
        owner,
        "tasks",
        task.id,
        {},
        { artifactIds: [...new Set([...(task.artifactIds ?? []), ...ids])] },
      );
      return ids.length;
    } catch (error) {
      backgroundFailure("salvage-sandbox-files", error);
      return 0;
    }
  }

  /**
   * 把电脑容器里这一轮新写/改过的文件也收成产物。
   *
   * 沙箱回收只覆盖 workspace_* 工具；但模型更常用 write_computer_file /
   * run_computer_command，文件落在容器的 /workspace（持久卷）——任务说「已生成」，
   * App 里却没有。实测：PPT 任务 337 秒做出 23KB 的真 pptx，产物里只有 report。
   *
   * 只捡 ≤2MB、创建/修改时间晚于任务开始的文件，最多 10 个。
   */
  private async salvageComputerFiles(owner: string, task: AgentTask): Promise<number> {
    if (!this.config.computerEnabled) return 0;
    // 维护每分钟对每个任务重跑一次收尾。没有幂等标记时，已结束的任务会被反复扫：
    // 每次把 8~10 个文件 base64 读进内存、重复建产物（CONFLICT），重启后直接 OOM。
    if (task.state?.computerSalvaged) return 0;
    try {
      const since = Math.floor(Date.parse(task.createdAt) / 1000) - 5;
      const script = [
        "cd /workspace 2>/dev/null || exit 0",
        `find . -type f -newermt "@${since}" -size -2M ! -path './node_modules/*' ! -path './.git/*' 2>/dev/null | head -10 | while IFS= read -r f; do`,
        `  printf '=== %s\\t%s\\t%s\\n' "$f" "$(file -b --mime-type "$f" 2>/dev/null || echo application/octet-stream)" "$(stat -c%s "$f" 2>/dev/null || echo 0)"`,
        "  base64 -w0 \"$f\" 2>/dev/null; printf '\\n'",
        "done",
      ].join("\n");
      const result = await this.computer.execute(owner, { command: script, cwd: "/workspace" });
      const lines = (result.stdout ?? "").split("\n");
      const found: { path: string; mime: string; bytes: number; base64: string }[] = [];
      for (let i = 0; i < lines.length; i += 1) {
        const header = lines[i];
        if (!header.startsWith("=== ")) continue;
        const [rawPath, mime = "application/octet-stream", rawBytes = "0"] = header
          .slice(4)
          .split("\t");
        const base64 = (lines[i + 1] ?? "").trim();
        if (!rawPath || !base64) continue;
        found.push({
          path: rawPath.replace(/^\.\//, ""),
          mime,
          bytes: Number(rawBytes) || 0,
          base64,
        });
      }
      if (!found.length) return 0;
      // 工具已经登记过的文件不要重复收：write_document 会同时写工作区并挂 artifact，
      // 这里再收一遍就会出两张一样的卡片（一张 mime 还是 octet-stream）。
      const existing = await this.db.list<AgentArtifact>(owner, "agent-artifacts");
      const covered = new Set(
        existing
          .filter((item) => item.taskId === task.id)
          .map((item) => String((item.data as { path?: unknown })?.path ?? ""))
          .filter(Boolean),
      );
      const ids: string[] = [];
      for (const file of found) {
        if (covered.has(file.path) || covered.has(`/workspace/${file.path}`)) continue;
        // 隐藏目录/文件不进成品：LibreOffice 把 fontconfig/dconf 缓存写进 HOME（=/workspace）
        if (file.path.split("/").some((part) => part.startsWith("."))) continue;
        const isText =
          file.bytes <= 200_000 &&
          (file.mime.startsWith("text/") ||
            // 容器里没有 `file` 命令时会一律回 octet-stream，按扩展名兜一手
            /\.(md|txt|py|js|ts|tsx|json|csv|html|css|ya?ml|sh)$/i.test(file.path));
        const data = isText
          ? {
              path: file.path,
              content: Buffer.from(file.base64, "base64").toString("utf8"),
              bytes: file.bytes,
            }
          : { path: file.path, base64: file.base64, mime: file.mime, bytes: file.bytes };
        const artifact = await this.artifact(
          owner,
          task,
          "file" as AgentArtifact["kind"],
          file.path,
          `${file.bytes} 字节 · 任务产出`,
          data,
          `computer:${file.path}`,
        );
        ids.push(artifact.id);
      }
      await this.db.compareAndSwap(
        owner,
        "tasks",
        task.id,
        {},
        {
          artifactIds: [...new Set([...(task.artifactIds ?? []), ...ids])],
          state: { ...task.state, computerSalvaged: true },
        },
      );
      return ids.length;
    } catch (error) {
      backgroundFailure("salvage-computer-files", error);
      return 0;
    }
  }

  private async publishOutcome(owner: string, saved: AgentTask) {
    // 照 Muse 的"用完就销毁"：任务一到终态，就把它名下的短时凭据全部吊销（显式吊销，不靠过期）
    try {
      const revoked = await revokeForTask(this.db, owner, saved.id);
      // 同一时刻把 git 代发句柄也清掉（凭据吊销已让它们失效，这里再收一道）
      const droppedHandles = revokeGitHandles(saved.id);
      if (droppedHandles)
        console.log(
          `[git-proxy] 任务 ${saved.id.slice(0, 8)} 结束，回收 ${droppedHandles} 个代发句柄`,
        );
      if (revoked)
        console.log(`[credentials] 任务 ${saved.id.slice(0, 8)} 结束，吊销短时凭据 ${revoked} 把`);
      // 沙箱"任务结束即重置"：任务里如果建过一次性工作区，这里连目录一起删掉
      const sandboxId = typeof saved.state?.sandboxId === "string" ? saved.state.sandboxId : "";
      if (sandboxId) {
        const root = defaultSandboxRoot(this.config.dataDir);
        // 沙箱马上要删：先把这一轮写出来的文本文件转成产物。
        // 不转的话 workspace_write_file 等于写进一个即将被删掉的目录 ——
        // 任务说「已写入」，用户在任何地方都找不到（2026-12-08 五种任务实测）。
        const salvaged = await this.salvageSandboxFiles(owner, saved, root, sandboxId);
        if (salvaged)
          console.log(`[sandbox] 任务 ${saved.id.slice(0, 8)} 结束，${salvaged} 个文件转成产物`);
        const removed = await destroySandbox(root, sandboxId);
        if (removed)
          console.log(`[sandbox] 任务 ${saved.id.slice(0, 8)} 结束，沙箱 ${sandboxId} 已重置`);
      }
    } catch {
      // 收尾失败不影响任务终态；凭据有 sweep 兜底，沙箱目录有孤儿清理兜底
    }
    // 沙箱之外还有电脑容器：模型常用 write_computer_file，文件落在那边的持久卷上
    const computerSalvaged = await this.salvageComputerFiles(owner, saved);
    if (computerSalvaged)
      console.log(
        `[computer] 任务 ${saved.id.slice(0, 8)} 结束，${computerSalvaged} 个文件转成产物`,
      );
    const task = await this.getTask(owner, saved.id);
    if (task.status === "succeeded") {
      await this.notify(
        owner,
        task.title,
        task.result ?? "工作已完成",
        task.id,
        `task-done:${task.id}`,
      );
      if (task.goalId) {
        for (let attempt = 0; attempt < 8; attempt++) {
          const goal = await this.db.get<Goal>(owner, "goals", task.goalId);
          if (!goal || goal.milestones.some((m) => m.id === task.id)) break;
          if (
            await this.db.compareAndSwap(
              owner,
              "goals",
              goal.id,
              { milestones: goal.milestones },
              {
                milestones: [...goal.milestones, { id: task.id, title: task.title, done: true }],
              },
            )
          )
            break;
        }
      }
    } else if (task.status === "failed") {
      await this.notify(
        owner,
        "任务需要处理",
        task.error ?? task.title,
        task.id,
        `task-error:${task.id}:${task.attempts}`,
      );
    } else if (task.status === "waiting_input") {
      await this.notify(
        owner,
        "Your details are needed",
        task.question ?? task.title,
        task.id,
        `input:${task.id}:${hash(task.question ?? "")}`,
      );
    } else if (task.status === "waiting_approval") {
      await this.notify(
        owner,
        "Ready for your review",
        task.title,
        task.id,
        `review:${task.actionId}`,
      );
    }
    const notice = z
      .object({ title: z.string(), body: z.string(), key: z.string() })
      .safeParse(task.state.notice);
    if ((task.status === "scheduled" || (task.status === "paused" && task.error)) && notice.success)
      await this.notify(owner, notice.data.title, notice.data.body, task.id, notice.data.key);
    // A watch pauses after repeated failures only once that task outcome has committed.
    if (task.kind === "monitor" && task.status === "paused" && task.error)
      await this.db.compareAndSwap(
        owner,
        "monitors",
        String(task.input.monitorId),
        { status: "active", error: task.error },
        { status: "paused" },
      );
  }
  private async document(
    owner: string,
    task: AgentTask,
    ctx: TaskContext,
  ): Promise<Partial<AgentTask>> {
    let source = task.state.source as { mail: Mail; fileId: string } | undefined;
    if (!source) {
      const w = await this.workspace.snapshot(owner);
      const mail = w.mail.find((m) => m.id === task.input.messageId);
      if (!mail) throw new Error("请选择一封带 PDF 附件的当前邮件来启动这个任务");
      const ref = mail.attachments[0];
      if (!ref) throw new Error("这封邮件没有 PDF 附件");
      await ctx.guard();
      let file: Artifact;
      try {
        file = await this.files.get(owner, ref);
      } catch (error) {
        if (!(error instanceof AppError && error.status === 404)) throw error;
        file = await this.workspace.importAttachment(owner, ref);
      }
      source = { mail, fileId: file.id };
      task = await ctx.checkpoint({
        state: { ...task.state, source },
        evidence: [this.mailEvidence(mail)],
        plan: task.plan.map((s, i) => ({ ...s, status: i === 0 ? "succeeded" : "pending" })),
      });
      await ctx.event("step", "找到了文档", file.name);
    }
    const fields = z
      .record(z.string(), z.union([z.string(), z.boolean()]))
      .optional()
      .parse(task.input.fields);
    if (!fields || !Object.keys(fields).length) {
      const file = await this.files.get(owner, source.fileId);
      const names = file.fields
        ?.filter((f) => f.type !== "unsupported")
        .map((f) => f.name)
        .join(", ");
      if (!names)
        throw new Error(
          "This PDF has no supported fillable fields. Open it in Files to review it.",
        );
      return {
        status: "waiting_input",
        question: `Enter the form values you want to use. Supported fields: ${names}. The original PDF will stay intact.`,
        state: {
          ...task.state,
          source,
          missingFields: file.fields?.filter((f) => f.type !== "unsupported"),
        },
      };
    }
    let filledId = typeof task.state.filledId === "string" ? task.state.filledId : undefined;
    if (!filledId) {
      await ctx.guard();
      const filled = await this.files.fill(owner, source.fileId, fields);
      filledId = filled.id;
      task = await ctx.checkpoint({
        state: { ...task.state, source, filledId },
        artifactIds: [filledId],
        plan: task.plan.map((s, i) => ({ ...s, status: i <= 1 ? "succeeded" : "pending" })),
      });
      await ctx.event("step", "已保存填写好的副本", filled.name);
    }
    const input: ProposalInput = {
      kind: "email.send",
      data: {
        to: [source.mail.from],
        cc: [],
        bcc: [],
        subject: /^re:/i.test(source.mail.subject)
          ? source.mail.subject
          : `Re: ${source.mail.subject}`,
        body:
          typeof task.input.reply === "string"
            ? task.input.reply
            : "Hello,\n\nPlease find the completed form attached.\n\nThank you.",
        attachmentIds: [filledId],
        threadId: source.mail.threadId,
        replyToMessageId: source.mail.id,
      },
    };
    const proposal = await this.prepare(owner, task, input, "document-reply", ctx);
    return {
      status: "waiting_approval",
      actionId: proposal.id,
      plan: task.plan.map((s, i) => ({
        ...s,
        status: i < 3 ? "succeeded" : i === 3 ? "waiting" : "pending",
      })),
    };
  }
  private async observe(
    owner: string,
    task: AgentTask,
    ctx: TaskContext,
  ): Promise<Partial<AgentTask>> {
    const monitor = await this.db.get<Monitor>(owner, "monitors", String(task.input.monitorId));
    if (!monitor) throw new Error("找不到这个监控");
    if (monitor.status !== "active")
      return { status: monitor.status === "paused" ? "paused" : "cancelled" };
    let observation: { url: string; title: string; text: string; sessionId?: string };
    if (monitor.url === "sample://availability") {
      if (this.config.mode !== "sample") throw new Error("示例来源不可用");
      const page = await this.db.get<{ text: string }>(owner, "sample-pages", "availability");
      observation = {
        url: monitor.url,
        title: "Sample dinner availability",
        text: page?.text ?? "No tables available. Check again later.",
      };
    } else {
      await ctx.guard();
      observation = await this.browser.observe(
        owner,
        monitor.url,
        typeof task.state.sessionId === "string" ? task.state.sessionId : undefined,
      );
    }
    const text = observation.text.replace(/\s+/g, " ").trim();
    const currentHash = hash(text);
    const previousHash =
      typeof task.state.lastHash === "string" ? task.state.lastHash : monitor.lastHash;
    const matched =
      monitor.condition === "change"
        ? Boolean(previousHash && previousHash !== currentHash)
        : monitor.condition === "contains"
          ? text.toLowerCase().includes(monitor.value.toLowerCase())
          : this.matchesPrice(text, Number(monitor.value));
    const previouslyMatched = Boolean(task.state.matched);
    // change 监控：存页面行 + 去掉相对时间后的整体指纹，用来判断「到底变了什么」。
    // 上游同源：CopilotKit/openmuse 2a68bb6
    const change = monitor.condition === "change";
    const lines = change ? pageLines(observation.text) : [];
    const timelessHash = change ? hash(withoutRelativeTimes(text)) : undefined;
    const savedPage =
      matched && change
        ? await this.db.get<MonitorPage>(owner, "monitor-pages", monitor.id)
        : undefined;
    // 已存的行可能跑在一次丢失的任务结果之前；只有 hash 对得上才当作基线。
    const baseline = savedPage?.hash === previousHash ? savedPage : undefined;
    // 整页只有相对时间变了（"3 分钟前"）：安静继续看，不报警。
    const quiet = Boolean(baseline?.timelessHash && baseline.timelessHash === timelessHash);
    const shouldNotify =
      matched && !quiet && (monitor.condition === "change" || !previouslyMatched);
    const diff = baseline && shouldNotify ? diffPage(baseline.lines, lines) : undefined;
    // 变化超出已存行时为空；这时告警正文回落到整页摘要。
    const changes = diff ? describePageDiff(diff) : "";
    const nextCheckAt = new Date(Date.now() + monitor.intervalMinutes * 60000).toISOString();
    await ctx.guard();
    // Worker lease is checked before each publication; monitor control also invalidates that lease.
    const savedMonitor = await this.db.compareAndSwap(
      owner,
      "monitors",
      monitor.id,
      { status: "active" },
      {
        checks: monitor.checks + 1,
        lastCheckedAt: date(),
        lastHash: currentHash,
        lastValue: text.slice(0, 1000),
        nextCheckAt,
        error: null,
      },
    );
    if (!savedMonitor) throw new LostLeaseError();
    // 保存页面行（供下一次 diff）；放在监控状态更新成功之后，避免丢租约时写入脏基线。
    if (change)
      await this.db.put(owner, "monitor-pages", {
        id: monitor.id,
        hash: currentHash,
        timelessHash,
        lines,
      });
    await ctx.event(
      "observation",
      previousHash ? "Checked for changes" : "Saved the first observation",
      text.slice(0, 1000),
    );
    if (shouldNotify) {
      await ctx.guard();
      await ctx.event("result", "发现了一处有意义的变化", changes || text.slice(0, 500));
    }
    const count = diff ? countPageDiff(diff) : "";
    return {
      status: "scheduled",
      nextRunAt: nextCheckAt,
      result: shouldNotify
        ? count
          ? `发现变化：${count}。通知已就绪。`
          : "发现变化。通知已就绪。"
        : "Watching. I'll check again on schedule.",
      state: {
        ...task.state,
        sessionId: observation.sessionId,
        lastHash: currentHash,
        resumingMonitor: false,
        matched,
        failures: 0,
        notice: shouldNotify
          ? {
              title: monitor.title,
              body: changes
                ? `已变化 ${observation.url}\n${changes}`
                : `Condition met at ${observation.url}: ${text.slice(0, 240)}`,
              key: `monitor:${monitor.id}:${currentHash}`,
            }
          : null,
      },
      error: null,
      evidence: [
        {
          id: monitor.id,
          kind: "web",
          title: observation.title,
          url: observation.url,
          excerpt: text.slice(0, 600),
        },
      ],
      plan: task.plan.map((s) => ({ ...s, status: "succeeded" })),
    };
  }
  private matchesPrice(text: string, threshold: number) {
    const matches = [...text.matchAll(/(?:\$|USD\s*)(\d+(?:,\d{3})*(?:\.\d{1,2})?)/g)];
    return matches.some((m) => Number(m[1].replace(/,/g, "")) < threshold);
  }
}
