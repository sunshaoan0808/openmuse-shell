import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import type {
  AgentIdentity,
  AgentMemory,
  AgentNotification,
} from "../../../../packages/domain/src/agent.ts";
import { AppError } from "../errors.ts";
import { readActivities } from "../live-activity.ts";
import { renderPdfPage } from "./pdf-pages.ts";
import { listPersonaTemplatesCached, personaSummary } from "./personas.ts";
import { previewDocument } from "./preview.ts";
import type { AgentService } from "./service.ts";
import { aggregateUsage } from "./usage.ts";

const text = z.string().trim().min(1).max(4000);
const memorySchema = z.object({ text, source: z.string().trim().min(1).max(200).optional() });
const goalPatchSchema = z.object({
  status: z.enum(["active", "paused", "completed"]).optional(),
  milestones: z
    .array(
      z.object({
        id: z.string().min(1).max(200),
        title: z.string().trim().min(1).max(200),
        done: z.boolean(),
      }),
    )
    .max(100)
    .optional(),
});

/**
 * 轮询快照里单条产物正文保留多少字：够渲染卡片摘要即可，
 * 完整正文点开时再按 id 取（见 GET /artifacts/:id）。
 */
const SLIM_CONTENT_CHARS = 300;

export function agentRoutes(service: AgentService): Hono<{ Variables: { owner: string } }> {
  const app = new Hono<{ Variables: { owner: string } }>();
  app.get("/", async (c) => {
    const owner = c.get("owner");
    const [snapshot, live] = await Promise.all([
      service.snapshot(owner),
      readActivities(service.db, owner),
    ]);
    // live：智能体此刻在干什么（App 的动态页显示实时状态）
    //
    // slim=1 给轮询用：产物正文（content/base64）不在快照里重复搬。
    // 实测默认快照 5.89MB，其中 4.6MB 是 491 条产物的正文/base64，而 App 每 3 秒拉一次——
    // 手机上就是「点一下要等一秒」：JS 线程一直在解析与重渲染这份快照。
    if (c.req.query("slim") !== "1") return c.json({ ...snapshot, live });
    const artifacts = snapshot.artifacts.map((artifact) => {
      const data = (artifact.data ?? {}) as Record<string, unknown>;
      const content = typeof data.content === "string" ? data.content : "";
      const base64 = typeof data.base64 === "string" ? data.base64 : "";
      if (!content && !base64) return artifact;
      return {
        ...artifact,
        data: {
          ...data,
          content:
            content.length > SLIM_CONTENT_CHARS ? content.slice(0, SLIM_CONTENT_CHARS) : content,
          base64: undefined,
          __slim: true,
          // 客户端据此决定要不要显示「保存 / 打开」并在点击时来取全文
          __hasBase64: Boolean(base64),
          size: content.length + base64.length,
        },
      };
    });
    // 任务结果同样只留摘要：列表只用到 resultSummary()，详情走 /tasks/:id 拿全文。
    const tasks = (snapshot.tasks ?? []).map((task) => {
      const result = typeof task.result === "string" ? task.result : "";
      if (result.length <= SLIM_CONTENT_CHARS) return task;
      return { ...task, result: `${result.slice(0, SLIM_CONTENT_CHARS)}…`, __slim: true };
    });
    // ETag：内容没变就回 304。手机上轮询最贵的是「下载 + JSON.parse + 重渲染」，
    // 304 让空闲时的这三笔开销全部归零（只有 live 变了才会重新下发）。
    const body = JSON.stringify({ ...snapshot, artifacts, tasks, live });
    const tag = `"${createHash("sha1").update(body).digest("hex")}"`;
    if (c.req.header("if-none-match") === tag) return c.body(null, 304);
    c.header("ETag", tag);
    return c.body(body, 200, { "content-type": "application/json; charset=utf-8" });
  });
  // 产物详情：轮询拿不到正文时按 id 单独取（点开文件才付这份流量）
  // 用量：网关没有用量接口，账本是我们自己按轮记的（RUN_FINISHED 的 usage）
  app.get("/usage", async (c) => {
    const days = Math.min(90, Math.max(1, Number(c.req.query("days")) || 30));
    return c.json(await aggregateUsage(service.db, c.get("owner"), days));
  });
  app.get("/artifacts/:id", async (c) => {
    const artifact = await service.db.get<Record<string, unknown>>(
      c.get("owner"),
      "agent-artifacts",
      c.req.param("id"),
    );
    if (!artifact) return c.json({ error: "没有这个产物" }, 404);
    return c.json(artifact);
  });
  // PDF 逐页渲染成图片：文本预览只给字，版式/表格要画出来才看得见
  app.get("/artifacts/:id/page/:page", async (c) => {
    const artifact = await service.db.get<{
      data?: { base64?: string; mime?: string; path?: string };
    }>(c.get("owner"), "agent-artifacts", c.req.param("id"));
    if (!artifact) return c.json({ error: "没有这个产物" }, 404);
    const data = artifact.data ?? {};
    const mime = data.mime ?? "";
    const name = data.path ?? "";
    if (!mime.includes("pdf") && !name.toLowerCase().endsWith(".pdf"))
      return c.json({ error: "只有 PDF 能逐页渲染" }, 400);
    if (typeof data.base64 !== "string" || !data.base64)
      return c.json({ error: "产物没有内容" }, 404);
    const page = Math.max(1, Number(c.req.param("page")) || 1);
    try {
      const rendered = await renderPdfPage(Buffer.from(data.base64, "base64"), page);
      c.header("content-type", "image/png");
      c.header("x-pdf-page", String(rendered.page));
      c.header("x-pdf-pages", String(rendered.pages));
      c.header("cache-control", "private, max-age=600");
      return c.body(new Uint8Array(rendered.bytes));
    } catch (error) {
      return c.json(
        { error: `渲染失败：${error instanceof Error ? error.message.slice(0, 120) : "未知错误"}` },
        500,
      );
    }
  });

  // 预览：docx/xlsx/pptx 转成可读文本，手机上点开就能看，不必先保存再找应用
  app.get("/artifacts/:id/preview", async (c) => {
    const artifact = await service.db.get<{
      data?: { base64?: string; mime?: string; path?: string; content?: string };
    }>(c.get("owner"), "agent-artifacts", c.req.param("id"));
    if (!artifact) return c.json({ error: "没有这个产物" }, 404);
    const data = artifact.data ?? {};
    if (typeof data.content === "string" && data.content.trim())
      return c.json({
        kind: "text",
        text: data.content.slice(0, 20_000),
        truncated: data.content.length > 20_000,
      });
    if (typeof data.base64 === "string" && data.base64)
      return c.json(
        await previewDocument(Buffer.from(data.base64, "base64"), data.mime ?? "", data.path ?? ""),
      );
    return c.json({ kind: "none", reason: "这个产物没有可预览的内容" });
  });
  app.post("/tasks", async (c) => {
    // 带 Idempotency-Key 的派活可以安全重试：同一个 key 只会产生一个任务
    // （手机网络抖动时 App 会重发，不会变成两个任务）。
    const key = c.req.header("Idempotency-Key")?.trim() || undefined;
    return c.json(await service.createTask(c.get("owner"), await c.req.json(), key), 201);
  });
  app.get("/tasks/:id", async (c) =>
    c.json(await service.detail(c.get("owner"), c.req.param("id"))),
  );
  app.post("/tasks/:id/control", async (c) => {
    const { action } = z
      .object({ action: z.enum(["pause", "resume", "cancel", "retry"]) })
      .parse(await c.req.json());
    return c.json(await service.control(c.get("owner"), c.req.param("id"), action));
  });
  app.post("/tasks/:id/input", async (c) => {
    const body = z
      .object({
        answer: z.string().trim().min(1).max(12000),
        fields: z
          .record(z.string().min(1).max(300), z.union([z.string().max(12000), z.boolean()]))
          .optional(),
      })
      .parse(await c.req.json());
    return c.json(
      await service.answer(c.get("owner"), c.req.param("id"), body.answer, body.fields),
    );
  });
  app.post("/tasks/:id/steer", async (c) => {
    const body = z
      .object({
        text: z.string().trim().min(1).max(4000),
      })
      .parse(await c.req.json());
    return c.json(await service.steer(c.get("owner"), c.req.param("id"), body.text));
  });
  app.post("/goals", async (c) =>
    c.json(await service.createGoal(c.get("owner"), await c.req.json()), 201),
  );
  app.post("/goals/:id", async (c) => {
    const body = goalPatchSchema.parse(await c.req.json());
    return c.json(await service.updateGoal(c.get("owner"), c.req.param("id"), body));
  });
  app.post("/monitors", async (c) =>
    c.json(await service.createMonitor(c.get("owner"), await c.req.json()), 201),
  );
  app.post("/monitors/:id/control", async (c) => {
    const { action } = z
      .object({ action: z.enum(["pause", "resume", "stop", "check"]) })
      .parse(await c.req.json());
    return c.json(await service.controlMonitor(c.get("owner"), c.req.param("id"), action));
  });
  // 任务级短时凭据（照 Muse 的 mint/revoke）
  app.get("/credentials", async (c) => c.json(await service.listCredentials(c.get("owner"))));
  app.post("/credentials", async (c) => {
    const body = z
      .object({
        label: z.string().trim().min(1).max(80),
        kind: z.enum(["git", "api", "ssh"]),
        scopes: z.array(z.string().trim().min(1).max(60)).max(12).optional(),
        ttlMs: z
          .number()
          .int()
          .positive()
          .max(24 * 60 * 60_000)
          .optional(),
        taskId: z.string().trim().min(1).max(120).optional(),
      })
      .parse(await c.req.json());
    return c.json(await service.mintCredential(c.get("owner"), body), 201);
  });
  app.post("/credentials/:id/revoke", async (c) =>
    c.json(await service.revokeCredential(c.get("owner"), c.req.param("id"), "manual")),
  );
  app.post("/ideas/refresh", async (c) => c.json(await service.refreshIdeas(c.get("owner"))));
  /**
   * 一条时间线（照 Muse 的 ActivityScreen）：任务 / 审批 / 产物按时间合成一条流。
   */
  app.get("/timeline", async (c) => {
    const url = new URL(c.req.url);
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const before = url.searchParams.get("before") ?? undefined;
    return c.json(
      await service.timeline(c.get("owner"), {
        limit: Number.isFinite(limit) ? limit : 50,
        before: before ?? undefined,
      }),
    );
  });

  /** 分页取灵感（照 Muse 的 IdeaCardsPaginationJson） */
  app.get("/ideas", async (c) => {
    const limit = Number(c.req.query("limit") ?? 20);
    const offset = Number(c.req.query("offset") ?? 0);
    return c.json(
      await service.ideasPage(
        c.get("owner"),
        Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 100) : 20,
        Number.isFinite(offset) && offset > 0 ? offset : 0,
      ),
    );
  });
  /** 照 Muse 的 IdeaCardExecute：按勾选的条目执行 */
  app.post("/ideas/:id/execute", async (c) => {
    const body = z
      .object({
        itemIds: z.array(z.string()).optional(),
        mode: z.string().trim().max(40).optional(),
      })
      .parse(await c.req.json().catch(() => ({})));
    return c.json(
      await service.executeIdea(c.get("owner"), c.req.param("id"), body.itemIds, body.mode),
    );
  });
  app.post("/ideas/:id", async (c) => {
    const body = z
      .object({
        action: z.enum(["accept", "dismiss", "restore", "feedback"]),
        prompt: z.string().trim().min(1).max(12000).optional(),
        value: z.enum(["up", "down"]).optional(),
      })
      .parse(await c.req.json());
    const owner = c.get("owner");
    const id = c.req.param("id");
    if (body.action === "feedback") {
      if (!body.value) throw new AppError("反馈需要 value：up 或 down");
      return c.json(await service.rateIdea(owner, id, body.value));
    }
    return c.json(await service.decideIdea(owner, id, body.action, body.prompt));
  });
  app.post("/memories", async (c) => {
    const body = memorySchema.parse(await c.req.json());
    const memory: AgentMemory = {
      id: randomUUID(),
      text: body.text,
      source: body.source ?? "You",
      createdAt: new Date().toISOString(),
    };
    return c.json(await service.db.put(c.get("owner"), "memories", memory), 201);
  });
  app.post("/memories/:id", async (c) => {
    const body = memorySchema.parse(await c.req.json());
    const memory = await service.db.compareAndSwap<AgentMemory>(
      c.get("owner"),
      "memories",
      c.req.param("id"),
      {},
      body,
    );
    if (!memory) throw new AppError("找不到这条记忆", 404);
    return c.json(memory);
  });
  app.post("/memories/:id/forget", async (c) => {
    if (!(await service.db.take(c.get("owner"), "memories", c.req.param("id"))))
      throw new AppError("找不到这条记忆", 404);
    return c.json({ ok: true });
  });
  app.post("/identity", async (c) => {
    const body = z
      .object({
        name: z.string().trim().min(1).max(80),
        tone: z.enum(["warm", "concise", "thoughtful"]),
        avatar: z.enum(["sky", "sand", "lilac"]).optional(),
        showChatUpdates: z.boolean().optional(),
        /** 绑定的角色 id（personas/templates 或 personas/runtime 下的目录名）；留空 = 用运行态角色 */
        personaId: z.string().trim().max(64).optional(),
      })
      .parse(await c.req.json());
    const owner = c.get("owner");
    await service.ensure(owner);
    // 解绑要写显式的 null：这条记录是**合并更新**（data || patch），字段缺席等于"不改"。
    const patch = { ...body, personaId: body.personaId ? body.personaId : null };
    const identity = await service.db.compareAndSwap<AgentIdentity>(
      owner,
      "agent-settings",
      "identity",
      {},
      patch,
    );
    if (!identity) throw new AppError("智能体身份已变更，刷新后重试", 409);
    return c.json(identity);
  });
  // 可选角色清单（App 设置页的角色选择器用）。磁盘资产、30 秒缓存，不带 SOUL/GENOME 正文。
  app.get("/personas", async (c) =>
    c.json({ personas: listPersonaTemplatesCached().map(personaSummary) }),
  );
  app.get("/notifications", async (c) =>
    c.json((await service.snapshot(c.get("owner"))).notifications),
  );
  app.post("/notifications/:id/read", async (c) => {
    const notification = await service.db.compareAndSwap<AgentNotification>(
      c.get("owner"),
      "notifications",
      c.req.param("id"),
      {},
      { read: true },
    );
    if (!notification) throw new AppError("找不到这条通知", 404);
    return c.json(notification);
  });
  app.post("/sample-page", async (c) => {
    if (service.config.mode !== "sample") throw new AppError("未找到", 404);
    const body = z.object({ text: z.string().max(100000) }).parse(await c.req.json());
    await service.db.put(c.get("owner"), "sample-pages", { id: "availability", text: body.text });
    return c.json({ ok: true });
  });
  return app;
}
