import { createHash, randomUUID } from "node:crypto";
import { type BaseEvent, EventType } from "@ag-ui/core";
import { recordUsage, type UsageEvent } from "./usage.ts";
import { MastraAgent } from "@ag-ui/mastra";
import { createOpenAI } from "@ai-sdk/openai";
import { Agent } from "@mastra/core/agent";
import { mergeMap, Observable } from "rxjs";
import { computerTools } from "../computer-tools.ts";
import type { Config } from "../config.ts";
import { MODEL_MAX_RETRIES } from "../config.ts";
import { createJevAdapter } from "../jev/adapter.ts";
import { JevService } from "../jev/service.ts";
import { presentChoicesSpec } from "../jev/tools.ts";
import { chatInstructions, jevInstructions } from "./chat-prompt.ts";
import { chatToolsOnDemand } from "./chat-tool-sets.ts";
import type { ChatToolContext } from "./chat-tools.ts";
import { lastUserText } from "./chat-tools.ts";
import { trimHistory } from "./history.ts";
import { forMastra } from "./mastra-tools.ts";
import { mcpTools } from "./mcp-tools.ts";
import type { AgentService } from "./service.ts";
import { reportStepLimit, splitTextAtToolCalls, stateTools } from "./tanstack-agent.ts";
import type { NeutralTool } from "./tool-kit.ts";

/**
 * C 路线的第二引擎：Mastra（与 OpenMuse 自带引擎并存、实战对比）。
 *
 * 与自带引擎的差异：
 * - 模型走 AI SDK 的 `chat()`（明确 /chat/completions，网关兼容性最好）；自带引擎走 `@tanstack/ai`
 *   的 OpenAI 适配器（该适配器 chat/completions 与 responses 两种端点都支持）；
 * - 工具集与自带引擎**同源**（`computerTools` + `chatTools` 经 `forMastra` 套壳），
 *   所以 Mastra 现在也能干活，不再是"只会聊天"；
 * - 审批链（AG-UI 的 TOOL_CALL_* 事件流）仍是自带引擎独有：Mastra 侧的工具直接执行；
 * - 系统提示词与自带引擎**共用一份**（`chat-prompt.ts`），从此不会两边漂移。
 */

/**
 * 把模型层的原始报错翻成用户能看懂的中文提示。
 *
 * 网关（zen，192.0.2.1:9527）在尖峰时会返回 5xx / "Service temporarily overloaded"，
 * 桥会把原始英文错误直接作为 RUN_ERROR 抛给界面；Mastra 的调用选项里并没有 maxRetries
 * （AgentConfig 与桥都不认这个字段），所以这里只做"说人话"，不做自动重试。
 */
const MAX_RUN_ATTEMPTS = 3;

function friendlyError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (/overloaded|ECONNRESET|ETIMEDOUT|socket hang up|fetch failed|50[0-9] /i.test(raw))
    return `模型网关暂时过载，请稍后重试。（原错误：${raw.slice(0, 120)}）`;
  return raw.slice(0, 300);
}

/** 每请求构造一个 AG-UI 兼容的 Mastra agent；缺配置返回 undefined。 */
export function createMastraChatAgent(
  config: Config,
  ctx: { service: AgentService; owner: string },
  /** 角色 + 长期记忆片段（由调用方 await loadAssistantContext 取得；两个引擎共用同一段）。 */
  contextBlock = "",
  /**
   * 剧本模式：只写正文，不挂工具。
   *
   * 37 个工具的 schema 实测 35.5KB —— 占整个请求体六成。对写小说毫无用处，
   * 却要让模型每轮先把它当输入读一遍（首字延迟的主要来源之一），
   * 还会诱使模型在写景时突然去调工具。
   */
  options: {
    storyMode?: boolean;
    /** 本轮的循环上限：聊天给小的（超了就转后台任务），任务里给大的。 */
    maxSteps?: number;
  } = {},
): MastraAgent | undefined {
  // 每请求一个 requestKey：与自带引擎一致——同一请求内重试不会重复建任务/目标，跨请求则会新建。
  const requestKey = randomUUID();
  const key = (name: string, value: unknown) =>
    `${requestKey}:${name}:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
  const runAbort = new AbortController();
  const signal = runAbort.signal;
  const baseURL = process.env.OPENAI_BASE_URL;
  const modelId = (config.model ?? "").replace(/^openai\//, "");
  if (!baseURL || !modelId) return undefined;
  const gateway = createOpenAI({
    baseURL,
    apiKey: process.env.OPENAI_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? "gateway",
  });
  // 与自带引擎同源的同一批工具，只换外壳（forMastra）。
  // threadId 用稳定的 owner 级键：Mastra 侧不做按线程的浏览器隔离，复用同一会话还能绕开
  // worker 的 maxSessions 上限（自带引擎的历史遗留问题，见 docs/自建后端可行性评估.md §9）。
  // 用户原话在 stream() 里才拿到，工具构造在前，所以用一个可变变量承接（同一作用域）
  let currentUserText: string | undefined;
  // JEV 与自带引擎同源：面板/证据都存在同一个 store 里，两条引擎看到的是同一份数据。
  const jevMode = config.jevMode ?? "off";
  const jevAdapter = jevMode === "off" ? undefined : createJevAdapter(config);
  // 用"off 优先"的三元写法，TS 才能在分支里把 jevMode 收窄成 sample|live
  const jev =
    jevMode === "off" || !jevAdapter
      ? undefined
      : new JevService({ store: ctx.service.db, adapter: jevAdapter, mode: jevMode });
  // 有 adapter 就说明不是 off；收窄给工具用
  const activeJevMode = jevMode === "live" ? ("live" as const) : ("sample" as const);
  const jevThreadId = `mastra:${ctx.owner}`;
  // 工具上下文里的会话号要在每轮开始时改成**真实的 App 会话号**：
  // 实时状态按会话展示，固定成 mastra:<owner> 会让所有会话互相串（用户已撞到）。
  let toolContext: ChatToolContext | undefined;
  const chatContext: ChatToolContext = {
    service: ctx.service,
    owner: ctx.owner,
    threadId: jevThreadId,
    requestKey,
    key,
    signal,
    userText: () => currentUserText,
    // JEV：记录读过的证据，present_choices 才能校验来源
    ...(jev
      ? {
          noteEvidence: (kind: "mail" | "web", id: string, text?: string) =>
            jev.noteEvidence(ctx.owner, jevThreadId, requestKey, kind, id, text),
        }
      : {}),
  };
  toolContext = chatContext;
  // 剧本模式不挂工具：35.5KB 的 schema 对写正文是纯负担（见 options 注释）。
  const tools = options.storyMode
    ? forMastra([])
    : forMastra([
        ...computerTools(
          ctx.service.computer,
          ctx.service.files,
          ctx.owner,
          `mastra:${requestKey}`,
          {
            signal,
          },
        ),
        ...chatToolsOnDemand(chatContext),
        // 选项/对比卡工具：上游只挂在自带引擎上，这里补到 Mastra 路径，否则我们这台跑 mastra 时功能是死的。
        // execute 里现取 latestUserText：spec 只在构造时吃一次 userMessage，而用户原话要到 stream() 才拿到。
        ...(jev
          ? ([
              {
                name: "present_choices",
                description: presentChoicesSpec(
                  jev,
                  ctx.owner,
                  jevThreadId,
                  requestKey,
                  signal,
                  activeJevMode,
                ).description,
                parameters: presentChoicesSpec(
                  jev,
                  ctx.owner,
                  jevThreadId,
                  requestKey,
                  signal,
                  activeJevMode,
                ).parameters,
                execute: (args: unknown) =>
                  presentChoicesSpec(
                    jev,
                    ctx.owner,
                    jevThreadId,
                    requestKey,
                    signal,
                    activeJevMode,
                    currentUserText,
                  ).execute(args as never),
              } satisfies NeutralTool,
            ] satisfies NeutralTool[])
          : []),
        // MCP 服务器上的工具（配置见 MCP_SERVERS；同步读缓存，连接由 startMcp 维护）
        ...mcpTools(),
        // App 状态工具：与自带引擎同名同义（自带引擎在 tanstackAgent 内部自动挂这两个）。
        // 客户端按工具名把结果转成 STATE_SNAPSHOT / STATE_DELTA，所以工具在、名字对，状态功能即对等。
        ...stateTools.map(
          (tool) =>
            ({
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
              execute: (args: unknown) => (tool.execute as (a: unknown) => Promise<unknown>)(args),
            }) as NeutralTool,
        ),
      ]);
  const agent = new Agent({
    id: "openmuse-mastra",
    name: "openmuse-mastra",
    // JEV 开启时把选项/对比卡的指令一并给模型（与自带引擎同一份指令）；
    // contextBlock = 角色 + 长期记忆，与自带引擎同源，避免两边漂移。
    instructions: `${chatInstructions()}${contextBlock}${jev ? jevInstructions() : ""}`,
    // 用 chat() 明确走 /chat/completions：网关是 OpenAI 兼容端点，不保证实现 /responses。
    model: gateway.chat(modelId),
    tools,
  });
  // 与自带引擎的 maxSteps: 10 对齐。
  // MastraAgent 桥在内部调 agent.stream() 时**不转发** maxSteps（AgentConfig 里也没有这个字段），
  // 而 Mastra 默认步数较小，多步工具任务会提前停。这里在实例上包一层 stream 注入该选项，
  // 不改 node_modules、不动桥的私有实现。
  // 注意：下面 stream 包装器的形参也叫 options（类型是 never），不能用它读配置。
  const chatMaxSteps = options?.maxSteps ?? 10;
  const stream = agent.stream.bind(agent);
  agent.stream = ((messages: never, options?: never) => {
    // 每轮刷新用户原话（跨语言兜底搜索要用它）
    currentUserText = lastUserText(messages);
    const opts = (options ?? {}) as { requestContext?: { get?: (k: string) => unknown } };
    // App 传来的上下文（自带引擎拼进系统提示词；Mastra 的 instructions 不支持函数，就在这里补一条系统消息）
    const agui = opts.requestContext?.get?.("ag-ui") as
      | { context?: { description?: string; value?: unknown }[] }
      | undefined;
    const extra = (agui?.context ?? [])
      .filter((c) => c && (c.description || c.value))
      .map(
        (c) =>
          `${c.description ?? "Context"}:\n${typeof c.value === "string" ? c.value : JSON.stringify(c.value)}`,
      )
      .join("\n");
    const withContext =
      extra && Array.isArray(messages)
        ? [{ role: "system", content: `## Context from the application\n${extra}` }, ...messages]
        : messages;
    // 历史按字数预算裁剪：长会话（实测 416 条 / 650 万字）整段发给上游时，
    // 网关会回 200 但零内容，用户看到的就是「发了没回复」。
    const trimmed = Array.isArray(withContext)
      ? trimHistory(withContext as { role?: string; content?: unknown }[])
      : withContext;
    return stream(
      trimmed as never,
      {
        ...opts,
        maxSteps: chatMaxSteps,
        // 与自带引擎的 MODEL_MAX_RETRIES 对齐（AI SDK 侧的重试次数）
        maxRetries: MODEL_MAX_RETRIES,
        abortSignal: runAbort.signal,
      } as never,
    );
  }) as typeof agent.stream;
  // 关键：框架每个请求都会 agent.clone()，而桥的 clone() 是 `new MastraAgent(this.config)`，
  // 在实例上直接挂的包装会在克隆时全部丢失（表现为这些增强"看似生效实则空转"）。
  // 所以包装统一放在 patch() 里，并对每个克隆体递归重贴。
  // 网关（OpenRouter 免费层）在高峰会返回过载类错误；AI SDK 的 maxRetries 不被桥转发，
  // 所以在这里做"整轮重试"：仅当本轮还没产生任何内容或工具调用时才重试。
  const retryable = (error: unknown) =>
    /overloaded|ECONNRESET|ETIMEDOUT|socket hang up|fetch failed|API call failed|\b(429|500|502|503|504)\b/i.test(
      error instanceof Error ? error.message : String(error),
    );

  const patch = (target: MastraAgent): MastraAgent => {
    // 取消信号：桥只取消它自己的 controller，把取消也传导给工具
    const baseAbort = target.abortRun.bind(target);
    target.abortRun = () => {
      runAbort.abort();
      baseAbort();
    };

    const baseRun = target.run.bind(target);
    target.run = ((input: Parameters<typeof baseRun>[0]) => {
      // 实时状态按会话展示：把这一轮的真实会话号（App 的 threadId）交给工具上下文。
      // 不这么做的话工具上下文里是笼统的 mastra:<owner>，所有会话的"正在…"会互相串。
      const threadId = (input as { threadId?: unknown }).threadId;
      if (toolContext && typeof threadId === "string") toolContext.threadId = threadId;
      // 这一轮已经拿到的工具结果：转后台任务时一起带过去，避免 worker 从头重查。
      const gathered: { name: string; text: string }[] = [];
      const callingNames = new Map<string, string>();
      const attempt = (n: number): Observable<BaseEvent> =>
        new Observable<BaseEvent>((subscriber) => {
          let produced = false;
          const sub = splitTextAtToolCalls(
            baseRun({
              ...input,
              // 与自带引擎同策略：客户端声明的工具只认 open_workspace，其余一律忽略
              tools: (input.tools ?? []).filter((tool) => tool.name === "open_workspace"),
            }),
          ).subscribe({
            next: (event) => {
              if (event.type === EventType.RUN_FINISHED)
                void recordUsage(
                  ctx.service.db,
                  ctx.owner,
                  "chat",
                  ctx.service.config.model,
                  event as UsageEvent,
                ).catch(() => undefined);
              if (event.type === EventType.TOOL_CALL_START) {
                const e = event as { toolCallId?: string; toolCallName?: string };
                if (e.toolCallId) callingNames.set(e.toolCallId, e.toolCallName ?? "tool");
              } else if (event.type === EventType.TOOL_CALL_RESULT) {
                const e = event as { toolCallId?: string; content?: unknown };
                const text =
                  typeof e.content === "string" ? e.content : JSON.stringify(e.content ?? "");
                if (text && text.length > 40)
                  gathered.push({ name: callingNames.get(e.toolCallId ?? "") ?? "tool", text });
              }
              if (event.type === EventType.RUN_STARTED) {
                // 重试时不再重复发 RUN_STARTED（客户端会把同一 run 当成重新开始）
                if (n > 1) return;
              } else {
                produced = true;
              }
              subscriber.next(event);
            },
            error: (error) => {
              if (!produced && n < MAX_RUN_ATTEMPTS && retryable(error)) {
                const message = error instanceof Error ? error.message : String(error);
                console.warn(
                  `[mastra] 模型调用失败，第 ${n} 次重试（上限 ${MAX_RUN_ATTEMPTS - 1}）：${message}`,
                );
                setTimeout(() => {
                  if (!subscriber.closed) attempt(n + 1).subscribe(subscriber);
                }, 900 * n);
                return;
              }
              subscriber.next({
                type: EventType.RUN_ERROR,
                message: friendlyError(error),
              } as BaseEvent);
              subscriber.complete();
            },
            complete: () => {
              // 上游「成功但零内容」：实测网关回 200、5 秒，AG-UI 侧只剩 RUN_STARTED，
              // 以前这种轮次直接判失败、等 60 秒续跑 —— 用户体感就是「发了没回复」。
              // 这里原地重试，最多 MAX_RUN_ATTEMPTS 次。
              if (!produced && n < MAX_RUN_ATTEMPTS) {
                console.warn(`[mastra] 上游空返回，第 ${n} 次原地重试（上限 ${MAX_RUN_ATTEMPTS}）`);
                setTimeout(() => {
                  if (!subscriber.closed) attempt(n + 1).subscribe(subscriber);
                }, 700 * n);
                return;
              }
              subscriber.complete();
            },
          });
          return () => sub.unsubscribe();
        });
      return reportStepLimit(attempt(1), chatMaxSteps, async ({ steps }: { steps: number }) => {
        // 走到步数上限还没收尾 = 这不是「几句能答完」的事。转成后台任务，
        // 由 worker 继续做（它能跑很久、能在 App 关掉后继续）。
        const ask = lastUserText((input as { messages?: unknown[] }).messages ?? []) ?? "";
        // 把最近几句对话一起带过去：只给一句「再说一遍刚才的笑话」，
        // 后台任务不知道「刚才」指什么，实测会跑去读邮件。
        const recent = (
          (input as { messages?: { role?: string; content?: unknown }[] }).messages ?? []
        )
          .slice(-6)
          .map(
            (message) => `${message.role ?? "?"}: ${String(message.content ?? "").slice(0, 400)}`,
          )
          .join("\n");
        // 只带最近几条、每条截断，总量压在 4K 字符内（任务 prompt 上限 12K）
        let notes = "";
        for (const item of gathered.slice(-6)) {
          const piece = `- ${item.name}: ${item.text.replace(/\s+/g, " ").slice(0, 700)}\n`;
          if (notes.length + piece.length > 4000) break;
          notes += piece;
        }
        try {
          const task = await ctx.service.createTask(
            ctx.owner,
            {
              kind: "agent",
              prompt:
                `${ask}\n\n（这一轮已经在聊天里试了 ${steps} 步还没做完，接下来把它做完。）` +
                (recent ? `\n\n最近对话（上下文）：\n${recent.slice(0, 2000)}` : "") +
                (notes
                  ? `\n\n以下是那几步里已经拿到的资料，可直接使用，不要重复查：\n${notes}`
                  : ""),
              threadId: (input as { threadId?: string }).threadId,
            },
            key("chat-escalate", { steps }),
          );
          return `这活儿要多步，我转到后台继续了（任务 ${String(task.id).slice(0, 8)}）。关掉 App 也会跑完，进展在 Activity 里。`;
        } catch {
          return "这活儿要多步，这一轮放不下。说「继续」我就接着做。";
        }
      }).pipe(mergeMap((events) => events));
    }) as typeof target.run;

    // 克隆体也要带上同样的包装（否则下个请求退回裸桥）
    const baseClone = target.clone.bind(target);
    target.clone = (() => patch(baseClone())) as typeof target.clone;
    return target;
  };

  const mastraAgent = patch(
    new MastraAgent({
      agent,
      resourceId: ctx.owner,
      // 模型（nemotron）在 AI SDK 工具调用路径上偶尔把参数碎片泄进文本流（如 【{"cursor":0,"loc":0}】）。
      // 打开后桥会用模型处理过的最终文本替换流式片段，代价是逐字流式可能退化——先用环境变量开关做 A/B。
      ...(process.env.MASTRA_PROCESSED_TEXT === "1" ? { useProcessedFinalText: true } : {}),
    }),
  );
  return mastraAgent;
}
