import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { MessageSchema } from "@ag-ui/core";
import { CopilotKitIntelligence } from "@copilotkit/runtime/v2";
import type { Context, Handler } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { z } from "zod";
import {
  emailDraftSchema,
  isPrivateHost,
  metaFromHtml,
  proposalSchema,
} from "../../../packages/domain/src/index.ts";
import {
  OPTIONAL_STORY_ZONE_NAMES,
  STORY_ZONE_NAMES,
} from "../../../packages/domain/src/story-zones.ts";
import { ActionService } from "./actions.ts";
import { agentConfigured, makeRuntime } from "./agent.ts";
import { createAuth } from "./auth.ts";
import { BrowserService } from "./browser.ts";
import {
  type AgUiLikeEvent,
  appendMessages,
  assembleTurnMessages,
  type ChatTurn,
  type Conversation,
  consumeSse,
  finishTurn,
  messagesSince,
  newTurn,
  noteReactionUsage,
  orderReactionsByUsage,
  REACTION_EMOJIS,
  toggleReaction,
  turnOutcome,
  unsendMessage,
} from "./chat-turns.ts";
import { ComputerService, type DockerRunner } from "./computer.ts";
import { computerRoutes } from "./computer-routes.ts";
import { assertApiDeploymentConfig, type Config, intelligenceConfigured } from "./config.ts";
import { AUDIT_MAX_LIMIT, type AuditQuery, type Store } from "./db.ts";
import { getApprovalService, recordApprovalDecision } from "./engine/approval-store.ts";
import { APPROVAL_MAX_LIMIT, type ApprovalRecord, isGrantScope } from "./engine/approvals.ts";
import { advanceEmotionFromTurn } from "./engine/assistant-context.ts";
import { DurableAgentRunner } from "./engine/durable-runner.ts";
import { rebuildMemoryFiles } from "./engine/memory-files.ts";
import { extractTurnTexts, sedimentTurnMemories } from "./engine/memory-sediment.ts";
import { agentRoutes } from "./engine/routes.ts";
import { AgentService } from "./engine/service.ts";
import { AppError, errorBody } from "./errors.ts";
import { Files } from "./files.ts";
import { gitProxyRoutes } from "./git-proxy.ts";
import { GoogleAuth } from "./google-auth.ts";
import { friendlyToolError, recordActivity } from "./live-activity.ts";
import { backgroundFailure } from "./log.ts";
import { markdownToHtml, wrapHtmlDocument } from "./markdown-html.ts";
import { publishRoutes } from "./publish.ts";
import { rateLimit } from "./rate-limit.ts";
import { SearchService } from "./search.ts";
import {
  conversationRecordId,
  mainThreadId,
  mergeThread,
  type SavedThread,
  sortThreads,
  titleFromMessages,
} from "./threads.ts";
import { synthesize, TtsError } from "./tts.ts";
import { WorkspaceService } from "./workspace.ts";

/** 日志脱敏：把常见令牌形状换成 [REDACTED]，避免 journald 里躺着可用凭据 */
export function scrubSecrets(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/(sk-|pk-|ghp_|gho_|github_pat_)[A-Za-z0-9_-]{8,}/g, "$1[REDACTED]")
    .replace(/([?&](?:token|key|access_key|apikey|api_key)=)[^&\s"']+/gi, "$1[REDACTED]");
}

/**
 * Fish TTS 的实际出口：GET 走查询串（客户端用 downloadAsync 直接落盘），POST 走 JSON。
 * 两者共用这一份，避免 GET/POST 文案与错误码漂移。
 */
async function speak(text: string, voice?: string, model?: string) {
  try {
    const audio = await synthesize(text, { voice, model });
    return new Response(audio.buffer as ArrayBuffer, {
      headers: {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "no-store",
        "Content-Length": String(audio.byteLength),
      },
    });
  } catch (error) {
    if (error instanceof TtsError)
      return Response.json({ error: error.message }, { status: error.status });
    return Response.json(
      { error: error instanceof Error ? error.message : "朗读失败" },
      { status: 502 },
    );
  }
}

export async function createApp(
  db: Store,
  config: Config,
  options: { docker?: DockerRunner } = {},
) {
  assertApiDeploymentConfig(config);
  const auth = await createAuth(db, config),
    files = new Files(db, config, auth),
    google = new GoogleAuth(db, config),
    workspace = new WorkspaceService(db, config, files, google);
  const actions = new ActionService(db, {
    execute: (owner, input, connectionId, targetVersion) =>
      workspace.execute(owner, input, connectionId, targetVersion),
    prepare: (owner, input, connectionId) => workspace.prepare(owner, input, connectionId),
    connected: (owner) => workspace.connected(owner),
    connection: (owner) => workspace.connection(owner),
  });
  const browser = new BrowserService(db, config, auth, files);
  const computer = new ComputerService(db, config, options.docker);
  const search = new SearchService(config, browser);
  const agent = new AgentService(db, config, workspace, files, actions, browser, computer, search);
  const intelligence = intelligenceConfigured(config)
    ? new CopilotKitIntelligence({
        apiKey: config.intelligenceApiKey ?? "local-shim",
        ...(config.intelligenceApiUrl ? { apiUrl: config.intelligenceApiUrl } : {}),
        ...(config.intelligenceWsUrl ? { wsUrl: config.intelligenceWsUrl } : {}),
      })
    : undefined;
  const runtime = makeRuntime(config, agent, auth, intelligence, new DurableAgentRunner(db));
  const app = new Hono<{ Variables: { owner: string } }>();
  const origins = new Set([...config.allowedOrigins, new URL(config.publicUrl).origin]);
  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    if (origin && !origins.has(origin)) return c.json({ error: "Origin is not allowed" }, 403);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.use(
    "*",
    cors({
      origin: (origin) => (origins.has(origin) ? origin : undefined),
      allowHeaders: ["Content-Type", "Authorization"],
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      credentials: true,
    }),
  );
  app.use(
    "*",
    bodyLimit({
      maxSize: 12 * 1024 * 1024,
      onError: (c) => c.json({ error: "请求过大；PDF 需在 10 MB 以内" }, 413),
    }),
  );
  // 限流在最前：先挡掉超频请求，再进访问日志（否则被 429 的请求也会刷日志）。
  // 默认 120/分钟对 App 太紧：轮询快照 + 同时盯几个任务，普通用户一分钟就能撞上 429，
  // 界面上表现为「点一下报错」。单人自用给 600，可用 RATE_LIMIT_MAX 覆盖。
  app.use(
    "/api/*",
    rateLimit(Boolean(config.trustProxy), {
      maxRequests: Number(process.env.RATE_LIMIT_MAX ?? 600),
    }),
  );
  // 访问日志：手机报"连不上/超时"时，唯一能判断"请求到底有没有到达服务端"的依据。
  // 只记方法、路径（去掉 query 里的敏感值）、状态码与耗时；不记请求体、不记鉴权头。
  app.use("*", async (c, next) => {
    const started = Date.now();
    await next();
    const path = c.req.path;
    if (path === "/api/health") return;
    const status = c.res.status;
    const ms = Date.now() - started;
    const slow = ms > 3000 ? "（慢）" : "";
    console.log(`[http] ${c.req.method} ${path} → ${status} ${ms}ms${slow}`);
  });
  app.onError((error, c) => {
    if (error instanceof z.ZodError)
      return c.json({ error: error.issues.map((i) => i.message).join("; ") }, 422);
    if (error instanceof AppError) {
      // B5 限流要告诉客户端"等多久"：Retry-After 头 + 响应体里的 retryAfter，
      // 否则用户只能反复撞墙（Muse 那边是"升级方案或等待词元重置"的双选项）。
      if (error.status === 429) {
        // 登录窗口是 60 秒：告诉客户端等多久，别让它每秒撞一次墙
        c.header("Retry-After", "60");
        return c.json(errorBody(error, 60), error.status);
      }
      return c.json(errorBody(error), error.status);
    }
    if (error.name === "PdfError" || error.name === "RecurringEventError")
      return c.json({ error: error.message }, 422);
    if (error instanceof SyntaxError) return c.json({ error: "请求数据无效" }, 400);
    // Provider and document errors are useful, but raw stack traces and token-bearing responses are not.
    // 日志只留内部可用的信息：原来只打 error.name（例如 "TypeError"），线上等于没有线索 —— 补上消息与栈，
    // 并顺手脱敏（日志进 journald，可能被转发或截图）。
    console.error(`[OpenMuse] ${error.name}: ${scrubSecrets(error.message)}`);
    if (error.stack)
      console.error(
        scrubSecrets(error.stack)
          .split("\n")
          .slice(0, 8)
          .map((line) => `    ${line.trim()}`)
          .join("\n"),
      );
    return c.json(
      {
        error:
          error.name === "PdfError" || error.name === "GoogleApiError"
            ? error.message
            : "请求失败，请检查服务端配置后重试。",
      },
      502,
    );
  });
  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      mode: config.mode,
      agentConfigured: agentConfigured(config),
      browserConfigured: Boolean(config.workerUrl && config.workerToken),
    }),
  );
  // APK 分发：把 APK_DIST 目录下的构建产物经本服务发出去（公网反代会全路径转到这里）
  // 朗读：把一段文字交给 Fish Audio 合成 mp3，直接回二进制（不落盘、不入库）
  app.get("/api/tts", (c) => speak(c.req.query("text") ?? "", c.req.query("voice")));
  app.post("/api/tts", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      text?: unknown;
      voice?: unknown;
      model?: unknown;
    };
    return speak(
      typeof body.text === "string" ? body.text : "",
      typeof body.voice === "string" ? body.voice : undefined,
      typeof body.model === "string" ? body.model : undefined,
    );
  });

  app.get("/download/:file", async (c) => {
    const dir = config.apkDistDir;
    if (!dir) return c.text("未配置 APK 分发目录", 404);
    const name = path.basename(c.req.param("file"));
    const full = path.join(dir, name);
    // 只允许 apk/zip 这类构建产物，且必须真实落在 dist 目录内
    if (!/\.(apk|aab)$/i.test(name) || !full.startsWith(path.resolve(dir) + path.sep)) {
      return c.text("不支持的文件", 404);
    }
    let info: Stats;
    try {
      info = await stat(full);
    } catch {
      return c.text("文件不存在", 404);
    }
    if (!info.isFile()) return c.text("文件不存在", 404);
    c.header("Content-Type", "application/vnd.android.package-archive");
    c.header("Content-Length", String(info.size));
    c.header(
      "Content-Disposition",
      `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    );
    return c.body(await readFile(full));
  });
  let loginWindow = 0,
    loginAttempts = 0;
  app.post("/api/session", async (c) => {
    if (Date.now() - loginWindow > 60000) {
      loginWindow = Date.now();
      loginAttempts = 0;
    }
    if (++loginAttempts > 30) throw new AppError("登录尝试过于频繁，请一分钟后再试。", 429);
    const body = z.object({ accessKey: z.string().optional() }).parse(await c.req.json());
    const session = await auth.session(body.accessKey);
    await workspace.ensureSample("local-user", actions);
    await agent.ensure("local-user");
    if (config.mode === "sample") await agent.refreshIdeas("local-user");
    return c.json(session);
  });
  app.get("/api/google/callback", async (c) => {
    if (c.req.query("error"))
      return c.html("<h1>Google connection cancelled</h1><p>You can return to OpenMuse.</p>", 400);
    const state = c.req.query("state"),
      code = c.req.query("code");
    if (!state || !code) throw new AppError("Google 回调不完整");
    await google.callback(state, code);
    return c.html(
      "<h1>Google is connected</h1><p>Return to OpenMuse and refresh your workspace.</p>",
    );
  });
  // 审计查询挂在裸路径 `/audit`（单子 §1.4 写的路径），它不在 `/api/*` 里，
  // 所以两条路径都挂上同一个鉴权中间件 —— `/audit` 的 `owner` 才有值。
  const ownerFromSession: Handler<{ Variables: { owner: string } }> = async (c, next) => {
    const signedRoute =
      /^\/api\/files\/[^/]+\/content$|^\/api\/browsers\/[^/]+\/(?:preview|console)$/.test(
        c.req.path,
      );
    // 签名 URL 只授予它那个页面真正需要的请求：读，以及控制台的输入。
    // 不这么做的话，一条签名链接对同一路径的**任何方法**都有效（含 DELETE/PUT），
    // 等于一张万能通行证。HEAD 按 GET 算 —— 浏览器预检和缓存校验会发它。
    // 上游同修：CopilotKit/openmuse 62be601
    const method = c.req.method === "HEAD" ? "GET" : c.req.method;
    const signedMethodOk =
      (method === "GET" && signedRoute) ||
      (method === "POST" && /^\/api\/browsers\/[^/]+\/console$/.test(c.req.path));
    const owner =
      signedMethodOk && c.req.query("signature")
        ? auth.verify(new URL(c.req.url))
        : await auth.owner(c.req.header("authorization"));
    c.set("owner", owner);
    await next();
  };
  app.use("/api/*", ownerFromSession);
  app.use("/audit", ownerFromSession);
  // 审批入口同样挂在裸路径上（单子 §3），带子路径的 approve/deny 也要鉴权。
  app.use("/approvals", ownerFromSession);
  app.use("/approvals/*", ownerFromSession);
  // 授权列表 / 撤销同样要鉴权（裸路径 + /api 前缀，与审批一致）。
  app.use("/grants", ownerFromSession);
  app.use("/grants/*", ownerFromSession);
  /**
   * 链接预览（对标 Muse 的 `HatchLinkPreviewKt`）：只取标题/描述，不抓缩略图。
   *
   * 这个端点会**替用户去访问任意 URL** —— 所以内网/本机地址一律拒绝：不拦就等于
   * 把自己的服务端白送成一个 SSRF 跳板（云元数据、内网面板）。
   */
  app.get("/api/link-preview", async (c) => {
    const raw = c.req.query("url") ?? "";
    let target: URL;
    try {
      target = new URL(raw);
    } catch {
      throw new AppError("链接无效。", 422);
    }
    if (target.protocol !== "http:" && target.protocol !== "https:")
      throw new AppError("只支持 http/https 链接。", 422);
    if (isPrivateHost(target.hostname)) throw new AppError("不支持内网地址。", 422);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetch(target, {
        signal: controller.signal,
        redirect: "follow",
        headers: { "user-agent": "OpenMuse-LinkPreview/1.0" },
      });
      if (!response.ok) throw new AppError(`打不开这个链接（HTTP ${response.status}）。`, 422);
      const type = response.headers.get("content-type") ?? "";
      if (!type.includes("text/html")) throw new AppError("这个链接不是网页，没法预览。", 422);
      return c.json({
        url: target.toString(),
        host: target.hostname.replace(/^www\./, ""),
        ...metaFromHtml(await response.text()),
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("打不开这个链接（超时或不可达）。", 422);
    } finally {
      clearTimeout(timer);
    }
  });
  app.get("/api/workspace", async (c) => {
    const [snapshot, reachable] = await Promise.all([
      workspace.snapshot(c.get("owner"), c.req.query("q")),
      browser.reachable(),
    ]);
    snapshot.browsers = snapshot.browsers.map((s) => browser.decorate(c.get("owner"), s));
    // A configured worker that does not answer is offline, not ready.
    snapshot.connections = snapshot.connections.map((connection) =>
      connection.id === "browser" && connection.status === "connected" && !reachable
        ? { ...connection, status: "unavailable" }
        : connection,
    );
    return c.json(snapshot);
  });
  // git 凭据代发代理：**故意挂在 /api/* 之外** —— 调用它的是沙箱，没有会话令牌，
  // 认证靠句柄本身（32 字节随机）= 一次性能力，且每次转发都重新校验凭据是否还有效。
  app.route("/git", gitProxyRoutes(db));
  // 公开只读链接：同样挂在 /api/* 之外 —— 拿到链接的人没有会话令牌，认证靠 token 本身
  app.route("/p", publishRoutes(files, config.publicUrl));
  app.route("/api/agent", agentRoutes(agent));
  app.route("/api/computer", computerRoutes(computer, files));
  app.get("/api/calendars", async (c) => c.json(await workspace.calendars(c.get("owner"))));
  app.get("/api/calendar/events", async (c) => {
    const query = z
      .object({
        calendarId: z.string().min(1).max(1024).optional(),
        timeMin: z.iso.datetime({ offset: true }).optional(),
        timeMax: z.iso.datetime({ offset: true }).optional(),
      })
      .parse(c.req.query());
    if (
      query.timeMin &&
      query.timeMax &&
      (Date.parse(query.timeMax) <= Date.parse(query.timeMin) ||
        Date.parse(query.timeMax) - Date.parse(query.timeMin) > 366 * 86400000)
    )
      throw new AppError("日历范围请选 1 个时刻到 366 天之间", 422);
    return c.json(await workspace.events(c.get("owner"), query));
  });
  app.get("/api/mail/threads/:id", async (c) =>
    c.json(await workspace.thread(c.get("owner"), c.req.param("id"))),
  );
  app.post("/api/actions", async (c) => {
    const input = proposalSchema.parse(await c.req.json());
    if (input.kind === "email.send")
      for (const id of input.data.attachmentIds) await files.get(c.get("owner"), id);
    return c.json(await actions.propose(c.get("owner"), input), 201);
  });
  app.post("/api/actions/:id/decide", async (c) => {
    const body = z
      .object({ hash: z.string(), decision: z.enum(["approve", "deny"]) })
      .parse(await c.req.json());
    return c.json(
      await actions.decide(c.get("owner"), c.req.param("id"), body.hash, body.decision),
    );
  });
  app.get("/api/drafts", async (c) => c.json(await db.list(c.get("owner"), "drafts")));
  // 审计查询（单子 §1.4，**只读**）：为什么这次工具调用被拦，复盘时全靠它。
  // owner 一律取会话里的那个（`c.get("owner")`）—— query 里那个 `owner` 只做一致性校验，
  // 不作为取数依据，否则这条只读接口就成了跨用户读审计的后门。
  const auditQuerySchema = z.object({
    owner: z.string().trim().min(1).optional(),
    threadId: z.string().trim().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(AUDIT_MAX_LIMIT).optional(),
  });
  const readAudit: Handler<{ Variables: { owner: string } }> = async (c) => {
    const owner = c.get("owner");
    const query = auditQuerySchema.parse(c.req.query());
    if (query.owner && query.owner !== owner) throw new AppError("只能查看自己的审计记录。", 403);
    const filters: AuditQuery = {
      ...(query.threadId ? { threadId: query.threadId } : {}),
      ...(query.limit ? { limit: query.limit } : {}),
    };
    return c.json({ audit: await db.listAudit(owner, filters) });
  };
  // 单子写的路径是 `/audit`；仓库其余读接口都在 `/api/*` 下（带会话鉴权中间件）。
  // 两条都注册，共用同一个 handler，鉴权口径也一致。
  app.get("/api/audit", readAudit);
  app.get("/audit", readAudit);

  // ---- 审批往返（P1b §3）----
  //
  // 取数口径与 `/audit` **逐条一致**：owner 一律取会话里的那个（`c.get("owner")`），
  // URL/query 里那个 `owner` 只做一致性校验，不一致回 403 —— 否则这条读接口就成了跨用户读审批的后门。
  const approvalQuerySchema = z.object({
    owner: z.string().trim().min(1).optional(),
    status: z.enum(["pending", "all"]).default("pending"),
    limit: z.coerce.number().int().min(1).max(APPROVAL_MAX_LIMIT).optional(),
  });
  /**
   * 审批后端没接上（库连不上 / 装配失败）时的统一出口 —— 优雅降级，不是 500。
   * 显式标注 `: never`，下面的 `if (!approvals) …` 才能让 TS 知道它之后不用判空。
   */
  const approvalBackendOr503: () => never = () => {
    throw new AppError("审批服务还没接上，暂时无法处理审批。", 503);
  };
  const listApprovalsFor = async (owner: string, url: URL) => {
    const query = approvalQuerySchema.parse(Object.fromEntries(url.searchParams));
    if (query.owner && query.owner !== owner) throw new AppError("只能查看自己的审批。", 403);
    const approvals = getApprovalService();
    if (!approvals) approvalBackendOr503();
    return {
      approvals: await approvals.list(owner, {
        status: query.status,
        ...(query.limit ? { limit: query.limit } : {}),
      }),
    };
  };
  const approveFor = async (owner: string, id: string, body: unknown) => {
    // scope 自己判而不用 z.enum：非法值要回 **400**（取值错误），不是 zod 那个 422。
    const { scope } = z.object({ scope: z.unknown().optional() }).parse(body);
    if (!isGrantScope(scope)) throw new AppError("scope 只能是 once / session / 24h。", 400);
    const approvals = getApprovalService();
    if (!approvals) approvalBackendOr503();
    const outcome = await approvals.approveChecked(owner, id, scope);
    // 三态分开回（P2b §2.3）：**超时作废**是 410，与"没有这条 / 已处理过"的 404 不是一回事 ——
    // 前者要让人知道"这次机会作废了、重新发起吧"，后者只是"找不到"（且不泄露存不存在）。
    if (!outcome.ok) {
      if (outcome.reason === "expired") {
        throw new AppError("这条待审批已经超时作废，请重新发起这次调用。", 410);
      }
      throw new AppError("找不到这条待审批（或者它已经被处理过了）。", 404);
    }
    recordApprovalDecision(owner, "approval_approved", outcome.approval);
    // `downgraded` 一并回给客户端：带警告的调用被服务端强制降成 once，界面要如实显示（§2.2）。
    return { approval: outcome.approval, grant: outcome.grant, downgraded: outcome.downgraded };
  };
  const denyFor = async (owner: string, id: string, body: unknown) => {
    const { reason, always } = z
      .object({ reason: z.string().trim().max(500).optional(), always: z.boolean().optional() })
      .parse(body);
    const approvals = getApprovalService();
    if (!approvals) approvalBackendOr503();
    const approval: ApprovalRecord | null = await approvals.deny(owner, id, reason, always);
    if (!approval) throw new AppError("找不到这条待审批（或者它已经被处理过了）。", 404);
    recordApprovalDecision(owner, "approval_denied", approval);
    // 拒绝**不产生任何放行**：响应里只有审批本身，没有 grant 字段。
    return { approval };
  };
  // 单子把路径写作 `/approvals/*`；仓库其余接口都在 `/api/*` 下。两种前缀都挂，动作完全一致。
  // 三个 handler 用 Hono 的 Context 类型（结构手写类型会因为缺 `json` 方法而不过）；
  // handler 与路由分开是为了让 `/api/*` 与裸路径两种前缀共用同一份实现。
  type OwnerContext = Context<{ Variables: { owner: string } }>;
  const readApprovals = async (c: OwnerContext) =>
    c.json(await listApprovalsFor(c.get("owner"), new URL(c.req.url)));
  // 路由是按字面量注册的，但 handler 抽出来之后 TS 不知道 `:id` 一定存在 —— 这里显式收一下。
  const idOf = (c: OwnerContext): string => {
    const id = c.req.param("id");
    if (!id) throw new AppError("缺少审批 id。", 400);
    return id;
  };
  const postApprove = async (c: OwnerContext) =>
    c.json(await approveFor(c.get("owner"), idOf(c), await c.req.json().catch(() => ({}))));
  const postDeny = async (c: OwnerContext) =>
    c.json(await denyFor(c.get("owner"), idOf(c), await c.req.json().catch(() => ({}))));
  app.get("/api/approvals", readApprovals);
  app.get("/approvals", readApprovals);
  app.post("/api/approvals/:id/approve", postApprove);
  app.post("/approvals/:id/approve", postApprove);
  app.post("/api/approvals/:id/deny", postDeny);
  app.post("/approvals/:id/deny", postDeny);

  // ---- 已授权限的列表与撤销（P2b §2.4）----
  //
  // 与审批同一套取数口径：owner 一律取会话里的那个，URL/query 里那个只做一致性校验，
  // 不一致回 403 —— 否则这就成了"翻别人已被授权的权限"的后门。
  const grantsFor = async (owner: string, url: URL) => {
    const query = z
      .object({
        owner: z.string().trim().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
      })
      .parse(Object.fromEntries(url.searchParams));
    if (query.owner && query.owner !== owner) throw new AppError("只能查看自己的授权。", 403);
    const approvals = getApprovalService();
    if (!approvals) approvalBackendOr503();
    return { grants: await approvals.listGrants(owner, query.limit ?? 50) };
  };
  const revokeGrantFor = async (owner: string, id: string) => {
    const approvals = getApprovalService();
    if (!approvals) approvalBackendOr503();
    const removed = await approvals.revokeGrant(owner, id);
    // 幂等（§2.4）：本来就不存在 / 别人的 / 已经撤过的，一律回成功语义 ——
    // 调用方只需要知道"它不再生效了"，`removed` 说明这次是不是真删掉一行。
    return { revoked: true, removed };
  };
  const grantIdOf = (c: OwnerContext): string => {
    const id = c.req.param("id");
    if (!id) throw new AppError("缺少授权 id。", 400);
    return id;
  };
  const readGrants = async (c: OwnerContext) =>
    c.json(await grantsFor(c.get("owner"), new URL(c.req.url)));
  const revokeGrant = async (c: OwnerContext) =>
    c.json(await revokeGrantFor(c.get("owner"), grantIdOf(c)));
  app.get("/api/grants", readGrants);
  app.get("/grants", readGrants);
  app.delete("/api/grants/:id", revokeGrant);
  app.delete("/grants/:id", revokeGrant);
  app.post("/api/drafts", async (c) => {
    const body = emailDraftSchema.extend({ id: z.string().optional() }).parse(await c.req.json());
    const existing = body.id
      ? await db.get<{ createdAt: string }>(c.get("owner"), "drafts", body.id)
      : null;
    if (body.id && !existing) throw new AppError("找不到这份草稿", 404);
    return c.json(
      await db.put(c.get("owner"), "drafts", {
        ...body,
        id: body.id ?? randomUUID(),
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      }),
      201,
    );
  });
  // 一轮对话最多跑这么久；超过就认为被上游卡住（模型网关内部重试可能很久）
  const TURN_TIMEOUT_MS = 5 * 60_000;
  // ---- 本地已保存会话（不走 CopilotKit 云线程）----
  const ensureThread = async (
    owner: string,
    id: string,
    options: {
      name?: string;
      archived?: boolean;
      autoTitle?: string;
      messageCount?: number;
      agentId?: string;
      storyMode?: boolean;
      zones?: string[];
    } = {},
  ): Promise<SavedThread> => {
    const existing = await db.get<SavedThread>(owner, "threads", id);
    const next = mergeThread(existing ?? undefined, id, {
      now: new Date().toISOString(),
      ...options,
    });
    await db.put(owner, "threads", next);
    return next;
  };
  app.get("/api/threads", async (c) => {
    const owner = c.get("owner");
    await ensureThread(owner, mainThreadId);
    return c.json({ threads: sortThreads(await db.list<SavedThread>(owner, "threads")) });
  });
  app.patch("/api/threads/:id", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const patch = z
      .object({
        name: z.string().trim().max(80).optional(),
        archived: z.boolean().optional(),
        // 剧本模式开关：按会话切换，agent 模式不受影响。
        storyMode: z.boolean().optional(),
        // 客户端渲染能力：只接受已知分区名，服务端据此只下发交集。
        zones: z
          .array(
            z.enum([...STORY_ZONE_NAMES, ...OPTIONAL_STORY_ZONE_NAMES] as [string, ...string[]]),
          )
          .max(12)
          .optional(),
      })
      .parse(body ?? {});
    const thread = await ensureThread(c.get("owner"), c.req.param("id"), patch);
    return c.json({ thread });
  });
  app.post("/api/threads/:id/archive", async (c) => {
    const thread = await ensureThread(c.get("owner"), c.req.param("id"), { archived: true });
    return c.json({ thread });
  });
  app.post("/api/threads/:id/unarchive", async (c) => {
    const thread = await ensureThread(c.get("owner"), c.req.param("id"), { archived: false });
    return c.json({ thread });
  });
  app.delete("/api/threads/:id", async (c) => {
    const owner = c.get("owner");
    const id = c.req.param("id");
    if (id === mainThreadId) throw new AppError("主会话不能删除");
    await db.remove(owner, "threads", id);
    await db.remove(owner, "conversations", conversationRecordId(id));
    return c.json({ ok: true });
  });
  app.get("/api/main-thread", async (c) => {
    const owner = c.get("owner");
    // 本地会话模式：不需要平台线程，用固定线程号，会话记录由我们自己存
    if (!intelligence) {
      await ensureThread(owner, mainThreadId);
      return c.json({ threadId: mainThreadId, existing: true });
    }
    await db.insertIfAbsent(owner, "conversation-settings", {
      id: "main",
      threadId: randomUUID(),
      existing: false,
    });
    const main = await db.get<{ threadId: string }>(owner, "conversation-settings", "main");
    if (!main) throw new AppError("主会话加载失败", 503);
    try {
      await intelligence.getOrCreateThread({
        threadId: main.threadId,
        userId: owner,
        agentId: "default",
      });
    } catch {
      throw new AppError("主会话不可用，检查多会话线程连接后重试。", 502);
    }
    return c.json({ threadId: main.threadId, existing: true });
  });
  const latestTurn = async (owner: string, threadId: string): Promise<ChatTurn | null> => {
    const turns = await db.list<ChatTurn>(owner, "turns");
    const mine = turns
      .filter((turn) => turn.threadId === threadId)
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
    const turn = mine[0] ?? null;
    if (turn?.status !== "running") return turn;
    // 看门狗：一轮跑够久了要么被上游拖住、要么早没了下文。
    // 不标它，App 会一直显示"正在生成"等一条永远不来的回复。
    if (Date.parse(turn.startedAt) + TURN_TIMEOUT_MS > Date.now()) return turn;
    const interrupted: ChatTurn = {
      ...turn,
      status: "interrupted",
      error: "这一轮太久没有结果（上游可能卡住了）",
      finishedAt: new Date().toISOString(),
    };
    await db.put(owner, "turns", interrupted);
    return interrupted;
  };
  // 带游标的读取：客户端记着自己看到哪（lastSeq），重连时只拉漏掉的（Telegram 那套 offset）
  app.get("/api/conversation", async (c) => {
    const owner = c.get("owner");
    const threadId = c.req.query("threadId");
    const since = c.req.query("since");
    const stored = await db.get<Conversation>(
      owner,
      "conversations",
      conversationRecordId(threadId),
    );
    let { messages, seq, tombstones } = messagesSince(
      stored,
      conversationRecordId(threadId),
      since === undefined ? undefined : Number(since),
    );
    // 全量读取时的回退：持久化运行器把这一轮的完整消息写在 `chat-messages`，
    // 而这里读的是 `conversations`。流被中断时后者会停在一条只有 toolCalls、
    // 没有正文的 assistant 上，客户端就永远看不到答案
    //（实测：西安天气那条，conversations 2 条 / chat-messages 5 条）。
    if (since === undefined && threadId) {
      const durable = await db
        .get<{ id: string; messages: { id: string; role: string; content?: unknown }[] }>(
          owner,
          "chat-messages",
          threadId,
        )
        .catch(() => null);
      const known = new Set(messages.map((message) => message.id));
      const extra = (durable?.messages ?? []).filter((message) => !known.has(message.id));
      if (extra.length > 0) {
        const base = Math.max(seq, ...messages.map((message) => message.seq ?? 0));
        messages = [
          ...messages,
          ...extra.map((message, index) => ({
            ...(message as unknown as (typeof messages)[number]),
            at: (message as { at?: string }).at ?? new Date().toISOString(),
            seq: base + index + 1,
          })),
        ];
        seq = base + extra.length;
      }
    }
    const turn = threadId ? await latestTurn(owner, threadId) : null;
    // tombstones 总是全量带上：增量里不含被撤回的消息，客户端靠它清掉本地副本（不复活）
    return c.json({ messages, seq, turn, tombstones });
  });
  // 撤回（对应 Muse 的 unsend）：只允许撤回你自己发的消息；写墓碑 + 从会话移除，按消息 id 幂等
  app.delete("/api/conversation", async (c) => {
    const owner = c.get("owner");
    const threadId = c.req.query("threadId");
    const messageId = c.req.query("messageId");
    if (!threadId || !messageId) throw new AppError("缺少会话或消息参数", 400);
    const recordId = conversationRecordId(threadId);
    const current = await db.get<Conversation>(owner, "conversations", recordId);
    const target = current?.messages.find((message) => message.id === messageId);
    if (!target) throw new AppError("这条消息不在会话里（可能已撤回）。", 404);
    if (target.role !== "user") throw new AppError("只能撤回你自己发的消息。", 422);
    const { next } = unsendMessage(current, recordId, messageId, new Date().toISOString());
    await db.put(owner, "conversations", next);
    return c.json({ ok: true });
  });
  // 消息反应（对应 Muse 的 reactions）：在固定表情集上切换；被改的消息 seq 顶到最新，
  // 游标增量会把它重投递给其它端。使用频率单独计数，反应面板按"用得多在前"排序。
  app.post("/api/conversation/reactions", async (c) => {
    const owner = c.get("owner");
    const body = z
      .object({
        threadId: z.string().min(1),
        messageId: z.string().min(1),
        emoji: z.string().min(1).max(8),
      })
      .parse(await c.req.json());
    if (!REACTION_EMOJIS.includes(body.emoji)) throw new AppError("不支持这个表情。", 422);
    const recordId = conversationRecordId(body.threadId);
    const current = await db.get<Conversation>(owner, "conversations", recordId);
    const { next, updated } = toggleReaction(
      current,
      recordId,
      body.messageId,
      body.emoji,
      new Date().toISOString(),
    );
    if (!updated) throw new AppError("这条消息不在会话里（可能已撤回）。", 404);
    await db.put(owner, "conversations", next);
    const usage =
      (await db.get<{ counts?: Record<string, number> }>(owner, "reaction-usage", "usage")) ?? {};
    await db.put(owner, "reaction-usage", {
      id: "usage",
      counts: noteReactionUsage(
        usage.counts,
        body.emoji,
        (updated.reactions as string[]).includes(body.emoji),
      ),
    });
    return c.json({ ok: true, reactions: updated.reactions ?? [] });
  });
  app.get("/api/conversation/reactions", async (c) => {
    const owner = c.get("owner");
    const usage =
      (await db.get<{ counts?: Record<string, number> }>(owner, "reaction-usage", "usage")) ?? {};
    return c.json({ emojis: orderReactionsByUsage(usage.counts) });
  });
  // 追加语义 + 按 id 幂等：重复送同一条不会变两条（至少一次投递要求）
  const appendConversation = async (
    owner: string,
    threadId: string | undefined,
    body: { messages?: unknown },
  ) => {
    const incoming = z.array(z.unknown()).max(1000).parse(body.messages);
    for (const message of incoming) MessageSchema.parse(message);
    const recordId = conversationRecordId(threadId);
    const current = await db.get<Conversation>(owner, "conversations", recordId);
    const { next, added } = appendMessages(current, recordId, incoming, new Date().toISOString());
    await db.put(owner, "conversations", next);
    if (threadId && added.length)
      await ensureThread(owner, threadId, {
        autoTitle: titleFromMessages(next.messages),
        messageCount: next.messages.length,
      });
    await db.put(owner, "conversations", next);
    return { ok: true, seq: next.seq, added: added.length };
  };
  const conversationBody = async (request: { json: () => Promise<unknown> }) => {
    try {
      return (await request.json()) as { messages?: unknown };
    } catch {
      return {} as { messages?: unknown };
    }
  };
  app.post("/api/conversation", async (c) =>
    c.json(
      await appendConversation(
        c.get("owner"),
        c.req.query("threadId"),
        await conversationBody(c.req),
      ),
    ),
  );
  app.put("/api/conversation", async (c) =>
    c.json(
      await appendConversation(
        c.get("owner"),
        c.req.query("threadId"),
        await conversationBody(c.req),
      ),
    ),
  );
  app.post("/api/files", async (c) => {
    const data = await c.req.parseBody();
    const file = data.file;
    if (!(file instanceof File)) throw new AppError("请选择文件（PDF、图片或文本文件）");
    return c.json(
      await files.import(
        c.get("owner"),
        file.name,
        new Uint8Array(await file.arrayBuffer()),
        "Uploaded by you",
      ),
      201,
    );
  });
  app.get("/api/files/:id/content", async (c) => {
    const file = await files.get(c.get("owner"), c.req.param("id"));
    c.header("Content-Type", file.mimeType || "application/octet-stream");
    c.header("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    return c.body(await files.bytes(c.get("owner"), file.id));
  });
  // 把文本型文件导出成 PDF（Muse 也有导出）：服务端转 HTML → 浏览器 worker 打印 → 存成一个新文件
  app.post("/api/files/:id/export", async (c) => {
    const body = z.object({ format: z.enum(["pdf", "html"]) }).parse(await c.req.json());
    const owner = c.get("owner");
    const file = await files.get(owner, c.req.param("id"));
    if (!file.mimeType.startsWith("text/"))
      throw new AppError("只有文本、Markdown 或网页文件能导出为 PDF。", 400);
    const text = new TextDecoder().decode(await files.bytes(owner, file.id));
    const isHtmlFile = file.mimeType === "text/html" || /\.html?$/i.test(file.name);
    const document = wrapHtmlDocument(file.name, isHtmlFile ? text : markdownToHtml(text));
    const name = file.name.replace(/\.[^.]+$/, "") || "导出";
    // HTML 导出不需要浏览器：转换器已经产出完整文档，直接存成文件
    if (body.format === "html")
      return c.json(
        await files.import(
          owner,
          `${name}.html`,
          Buffer.from(document, "utf-8"),
          `导出为 HTML：${file.name}`,
        ),
        201,
      );
    const pdf = await browser.exportPdf(owner, "exports", document);
    return c.json(await files.import(owner, `${name}.pdf`, pdf, `导出为 PDF：${file.name}`), 201);
  });
  // 发布：生成/复用一条公开只读链接（token 即能力，停止发布立刻失效）
  app.post("/api/files/:id/publish", async (c) => {
    // 全部可选：不传 = 保持原样，传空串 = 清掉（"再发一次"就是更新发布页设置的入口）
    const body = z
      .object({
        title: z.string().trim().max(120).optional(),
        description: z.string().trim().max(300).optional(),
        coverId: z.string().trim().max(80).optional(),
      })
      .parse(await c.req.json().catch(() => ({})));
    return c.json(await files.publish(c.get("owner"), c.req.param("id"), body));
  });
  app.delete("/api/files/:id/publish", async (c) =>
    c.json(await files.stopPublish(c.get("owner"), c.req.param("id"))),
  );
  app.post("/api/files/:id/fill", async (c) => {
    const body = z
      .object({ fields: z.record(z.string(), z.union([z.string(), z.boolean()])) })
      .parse(await c.req.json());
    return c.json(await files.fill(c.get("owner"), c.req.param("id"), body.fields), 201);
  });
  app.post("/api/mail/import-attachment", async (c) => {
    const body = z.object({ reference: z.string() }).parse(await c.req.json());
    return c.json(await workspace.importAttachment(c.get("owner"), body.reference), 201);
  });
  app.post("/api/google/connect", async (c) => {
    const body = z.object({ capability: z.enum(["read", "write"]) }).parse(await c.req.json());
    if (config.mode === "sample") {
      await db.put(c.get("owner"), "settings", {
        id: "google",
        enabled: true,
        connectionId: randomUUID(),
      });
      return c.json({ url: null, connected: true });
    }
    return c.json(await google.connect(c.get("owner"), body.capability === "write"));
  });
  app.post("/api/google/disconnect", async (c) => {
    if (config.mode === "sample")
      await db.put(c.get("owner"), "settings", { id: "google", enabled: false });
    else await google.disconnect(c.get("owner"));
    return c.json({ ok: true });
  });
  app.post("/api/browsers", async (c) => {
    const body = z.object({ url: z.url().max(4096) }).parse(await c.req.json());
    return c.json(await browser.create(c.get("owner"), body.url), 201);
  });
  app.get("/api/browsers/:id", async (c) => {
    const owner = c.get("owner");
    return c.json(browser.decorate(owner, await browser.get(owner, c.req.param("id"))));
  });
  app.post("/api/browsers/:id/navigate", async (c) => {
    const body = z.object({ url: z.url().max(4096) }).parse(await c.req.json());
    return c.json(await browser.navigate(c.get("owner"), c.req.param("id"), body.url));
  });
  app.post("/api/browsers/:id/close", async (c) =>
    c.json(await browser.close(c.get("owner"), c.req.param("id"))),
  );
  app.get("/api/browsers/:id/read", async (c) =>
    c.json(await browser.read(c.get("owner"), c.req.param("id"))),
  );
  app.post("/api/browsers/:id/reopen", async (c) => {
    const raw = await c.req.text();
    const body = z.object({ url: z.url().max(4096).optional() }).parse(raw ? JSON.parse(raw) : {});
    return c.json(await browser.reopen(c.get("owner"), c.req.param("id"), body.url));
  });
  app.post("/api/browsers/:id/import-downloads", async (c) =>
    c.json(await browser.imports(c.get("owner"), c.req.param("id"))),
  );
  app.get("/api/browsers/:id/preview", async (c) => {
    const quality = Number(c.req.query("quality") ?? "");
    const { response, session } = await browser.preview(
      c.get("owner"),
      c.req.param("id"),
      Number.isFinite(quality) && quality >= 20 && quality <= 90 ? { quality } : {},
    );
    c.header("Content-Type", response.headers.get("content-type") ?? "image/png");
    // 控制台每帧都要显示"当前在哪"，跟截图同一响应带回去，省一次往返。
    // HTTP 头只能是 ASCII，标题要 encodeURIComponent（控制台那边 decode）。
    c.header("x-page-url", session.url);
    c.header("x-page-title", encodeURIComponent(session.title));
    return c.body(await response.arrayBuffer());
  });
  app.get("/api/browsers/:id/console", async (c) => {
    await browser.get(c.get("owner"), c.req.param("id"));
    c.header(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' blob:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
    );
    return c.html(browser.console(c.get("owner"), c.req.param("id")));
  });
  app.post("/api/browsers/:id/console", async (c) => {
    await browser.input(c.get("owner"), c.req.param("id"), await c.req.json());
    return c.json({ ok: true });
  });
  // 新会话的 threadId 由客户端本地生成，平台上并不存在；运行时直接去取线程会 404
  // THREAD_NOT_FOUND，用户看到的就是"发了消息没有任何回复"。这里先 get-or-create 建好平台
  // 线程再交给运行时。已建过的记在内存里，避免每个请求都多打一次平台。
  const knownThreads = new Set<string>();
  const THREAD_ID_RE =
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
  const copilotRuntimeHandler: Handler = async (c) => {
    // 本轮对话的 turn 记录（请求内局部，避免并发互相覆盖）
    let turn: ChatTurn | undefined;
    if (!agentConfigured(config))
      throw new AppError("要开始聊天，请配置模型与供应商 API key，或一个有效的 AG-UI 端点", 503);
    try {
      let threadId: string | undefined;
      let runId: string | undefined;
      let messages: unknown[] | undefined;
      if (c.req.method !== "GET" && c.req.method !== "HEAD") {
        const text = await c.req.raw.clone().text();
        if (text) {
          try {
            const body = JSON.parse(text) as {
              threadId?: unknown;
              runId?: unknown;
              messages?: unknown;
            };
            if (typeof body.threadId === "string") threadId = body.threadId;
            if (typeof body.runId === "string") runId = body.runId;
            if (Array.isArray(body.messages)) messages = body.messages;
          } catch {
            // 非 JSON 请求体，忽略
          }
        }
      }
      threadId ??= c.req.path.match(/\/threads\/([0-9a-fA-F-]{36})/)?.[1];
      if (intelligence && threadId && THREAD_ID_RE.test(threadId) && !knownThreads.has(threadId)) {
        await intelligence.getOrCreateThread({
          threadId,
          userId: c.get("owner"),
          agentId: "default",
        });
        knownThreads.add(threadId);
      }
      // 本地会话：进一次对话就把会话登记下来（带上自动标题与消息），
      // 这样侧会话会自己出现在列表里，历史也不依赖 App 主动保存。
      // 一轮对话独立成 turn 记录：即便客户端断开，下面的后台分支也会把回复写进会话
      if (threadId && runId) {
        // 记下这一轮由哪条用户消息触发：客户端要靠它对账，别拿上一轮的终态收掉自己
        const lastUserMessageId = [...(messages ?? [])]
          .reverse()
          .find((message) => (message as { role?: string }).role === "user") as
          | { id?: string }
          | undefined;
        turn = newTurn(
          runId,
          threadId,
          new Date().toISOString(),
          typeof lastUserMessageId?.id === "string" ? lastUserMessageId.id : undefined,
        );
        await db.put(c.get("owner"), "turns", turn);
      }
      if (threadId && !intelligence) {
        const owner = c.get("owner");
        await ensureThread(owner, threadId, {
          autoTitle: titleFromMessages(messages),
          messageCount: messages?.length,
        });
        if (messages?.length) {
          try {
            for (const message of messages) MessageSchema.parse(message);
            // 追加而不是替换：后台那一支可能已经写入了这一轮的回复，
            // 用客户端发来的（可能还不含回复的）列表覆盖会把回复弄丢。
            const recordId = conversationRecordId(threadId);
            const current = await db.get<Conversation>(owner, "conversations", recordId);
            const { next } = appendMessages(current, recordId, messages, new Date().toISOString());
            await db.put(owner, "conversations", next);
          } catch {
            // 消息形状不合规就不落库，别影响这一轮对话
          }
        }
      }
    } catch (error) {
      // 不阻断请求：让运行时按原路径如实报错，日志里留下原因
      backgroundFailure("copilotkit-thread-precreate", error);
    }
    const response = await runtime.fetch(c.req.raw);
    // Runtime 1.70 emits SSE strings; a WHATWG Response body requires byte chunks.
    const encoder = new TextEncoder();
    const converted = response.body?.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
        },
      }),
    );
    const activeTurn = turn;
    if (!converted || !activeTurn)
      return new Response(converted ?? null, {
        status: response.status,
        headers: response.headers,
      });
    // 关键：同一条流分两路。客户端那支断了（杀掉 App）不影响另一支，
    // 后台那支把这一轮产生的消息写进会话——重开就能看到完整回复。
    const [toClient, toStore] = converted.tee();
    const owner = c.get("owner");
    void (async () => {
      const collected: AgUiLikeEvent[] = [];
      const { error } = await consumeSse(toStore, (events) => collected.push(...events));
      const now = new Date().toISOString();
      const produced = assembleTurnMessages(collected, now);
      const turnTexts = extractTurnTexts(produced);
      const outcome = error
        ? { status: "failed" as const, error: `连接中断：${error}` }
        : turnOutcome(collected);
      try {
        if (produced.length && activeTurn.threadId) {
          const recordId = conversationRecordId(activeTurn.threadId);
          const current = await db.get<Conversation>(owner, "conversations", recordId);
          const { next } = appendMessages(current, recordId, produced, now);
          await db.put(owner, "conversations", next);
          await ensureThread(owner, activeTurn.threadId, { messageCount: next.messages.length });
        }
        // 记下这一轮产出的助手消息：失败续跑时先摘掉这些半截回答，
        // 否则同一问题会并排出现两条回复（用户看到的就是「回复两次」）。
        const producedIds = produced
          .filter((message) => message.role === "assistant" && String(message.content ?? "").trim())
          .map((message) => message.id);
        await db.put(
          owner,
          "turns",
          finishTurn(activeTurn, { ...outcome, now, producedMessageIds: producedIds }),
        );
        // 情绪推进：一轮结束后按角色光谱更新情感状态，下一轮注入时生效
        // （见 engine/emotion.ts）。放在后台这一支、失败只影响情绪本身——
        // 它绝不能拖垮这一轮的存储与回复。
        void advanceEmotionFromTurn(agent, owner, produced).catch(() => {});
        // 记忆自动沉淀：判断这一轮有没有值得长期记住的东西（见 engine/memory-sediment.ts）。
        // 自带闸门（过短/纯应答不调模型、同一 owner 15 秒内只跑一次），同样静默失败。
        void sedimentTurnMemories(db, owner, turnTexts.userText, turnTexts.assistantText, {
          // 生产接线：把真实 store 交给沉淀侧的**可回滚日志**（`kind='memory-log'`）。
          logSink: db,
          // 出处：这一轮产生的消息 id 与线程 —— 以后查「这条记忆凭什么这么记」能回到原话。
          source: {
            threadId: activeTurn.threadId,
            messageIds: produced.map((message) => message.id).filter(Boolean),
            at: now,
          },
        }).then(
          (outcome) => {
            // 记忆一变就重建档案文件（幂等，失败静默）：索引/按天/专题三份视图跟上库。
            void rebuildMemoryFiles(db, owner).catch(() => {});
            if (outcome.added.length || outcome.revised.length) {
              console.log(
                `[memory] 自动沉淀 owner=${owner}：新增 ${outcome.added.length} 条，` +
                  `修正 ${outcome.revised.length} 条`,
              );
            }
          },
          () => {},
        );
        // 这一轮没成功时把实时状态改成"出错了"：否则界面上那条"正在搜索网页…"会一直挂到
        // 90 秒窗口过期，而屏幕上其实已经弹了红色报错（真机撞到过："状态正在搜索，实际已经报错"）
        if (outcome.status === "failed" || outcome.status === "interrupted") {
          await recordActivity(db, owner, {
            id: "current",
            threadId: activeTurn.threadId,
            tool: "error",
            text: outcome.status === "failed" ? "刚才出错了" : "这一轮被打断了",
            detail: friendlyToolError(outcome.error ?? ""),
            at: now,
          });
        }
      } catch (failure) {
        backgroundFailure("chat-turn-persist", failure);
      }
    })();
    return new Response(toClient, { status: response.status, headers: response.headers });
  };
  // 客户端 runtimeUrl 是**不带尾段**的 /api/copilotkit，而 Hono 的 "/*" 不匹配裸路径 ——
  // 之前裸路径落到 404，用户侧表现为「Runtime info request failed with status 404」。两条都注册。
  app.all("/api/copilotkit", copilotRuntimeHandler);
  app.all("/api/copilotkit/*", copilotRuntimeHandler);
  app.get("/", (c) =>
    c.json({ name: "OpenMuse", app: "http://localhost:8081", health: "/api/health" }),
  );
  return { app, auth, files, actions, workspace, agent, computer };
}
