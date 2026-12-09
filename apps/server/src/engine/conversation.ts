import "../config.ts";
import { createHash, randomUUID } from "node:crypto";
import { AbstractAgent } from "@ag-ui/client";
import { type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/core";
import { Observable } from "rxjs";
import { jevActionPrefix, parseJevAction } from "../../../../packages/domain/src/jev.ts";
import { zonesForNames } from "../../../../packages/domain/src/story-zones.ts";
import { computerInstructions, computerTools } from "../computer-tools.ts";
import type { Config } from "../config.ts";
import { enabledOptionalZones, modelSpec } from "../config.ts";
import { createJevAdapter, type JevAdapter } from "../jev/adapter.ts";
import { JevService } from "../jev/service.ts";
import { presentChoicesTool } from "../jev/tools.ts";
import { resolveStoryConfig } from "../threads.ts";
import { loadAssistantContext } from "./assistant-context.ts";
import { chatInstructions, jevInstructions } from "./chat-prompt.ts";
import { chatToolsOnDemand } from "./chat-tool-sets.ts";
import { lastUserText } from "./chat-tools.ts";
import { mcpTools } from "./mcp-tools.ts";
import type { AgentService } from "./service.ts";
import { tanstackAgent } from "./tanstack-agent.ts";
import { forAgUi } from "./tool-kit.ts";

export class ConversationAgent extends AbstractAgent {
  constructor(
    private readonly config: Config,
    private readonly service: AgentService,
    private readonly owner: string,
    private readonly jevAdapter: JevAdapter | undefined = createJevAdapter(config),
  ) {
    super({ agentId: "default" });
  }
  clone(): ConversationAgent {
    return new ConversationAgent(this.config, this.service, this.owner, this.jevAdapter);
  }
  run(input: RunAgentInput): Observable<BaseEvent> {
    return this.runInternal(input, false);
  }
  private runInternal(input: RunAgentInput, choiceContinuation: boolean): Observable<BaseEvent> {
    const latest = input.messages.filter((m) => m.role === "user").at(-1);
    const requestKey = `${input.threadId}:${latest?.id ?? input.runId}`;
    const jevMode = this.config.jevMode ?? "off";
    const jev =
      jevMode === "off" || !this.jevAdapter
        ? null
        : new JevService({ store: this.service.db, adapter: this.jevAdapter, mode: jevMode });
    const latestText = typeof latest?.content === "string" ? latest.content : "";
    if (latestText.startsWith(jevActionPrefix))
      return new Observable((subscriber) => {
        let subscription: { unsubscribe(): void } | undefined;
        let cancelled = false;
        void (async () => {
          try {
            if (!jev) throw new Error("Choices are unavailable in this conversation");
            const action = parseJevAction(latestText);
            if (!action) throw new Error("The choice could not be read");
            const selection = await jev.select(this.owner, input.threadId, action);
            if (cancelled) return;
            const messages = input.messages.map((message) =>
              message === latest ? { ...message, content: selection.continuation } : message,
            );
            subscription = this.runInternal({ ...input, messages }, true).subscribe(subscriber);
          } catch (error) {
            if (cancelled) return;
            subscriber.next({
              type: EventType.RUN_ERROR,
              message: error instanceof Error ? error.message : "Could not select this choice",
            });
            subscriber.complete();
          }
        })();
        return () => {
          cancelled = true;
          subscription?.unsubscribe();
        };
      });
    if (this.config.agentBackend === "sample")
      return this.expireOnUserTurn(
        new Observable((subscriber) => {
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          });
          void this.sample(
            typeof latest?.content === "string" ? latest.content : "",
            requestKey,
            input.threadId,
          )
            .then(({ content, task }) => {
              const id = randomUUID();
              subscriber.next({
                type: EventType.TEXT_MESSAGE_START,
                messageId: id,
                role: "assistant",
              });
              subscriber.next({
                type: EventType.TEXT_MESSAGE_CONTENT,
                messageId: id,
                delta: content,
              });
              subscriber.next({ type: EventType.TEXT_MESSAGE_END, messageId: id });
              if (task) {
                const toolCallId = randomUUID();
                subscriber.next({
                  type: EventType.TOOL_CALL_START,
                  toolCallId,
                  toolCallName: "delegate_task",
                  parentMessageId: id,
                });
                subscriber.next({
                  type: EventType.TOOL_CALL_ARGS,
                  toolCallId,
                  delta: JSON.stringify({ prompt: task.prompt, kind: task.kind }),
                });
                subscriber.next({ type: EventType.TOOL_CALL_END, toolCallId });
                subscriber.next({
                  type: EventType.TOOL_CALL_RESULT,
                  toolCallId,
                  messageId: randomUUID(),
                  role: "tool",
                  content: JSON.stringify({ id: task.id }),
                });
              }
              subscriber.next({
                type: EventType.RUN_FINISHED,
                threadId: input.threadId,
                runId: input.runId,
              });
              subscriber.complete();
            })
            .catch((error) => {
              subscriber.next({
                type: EventType.RUN_ERROR,
                message: error instanceof Error ? error.message : "Could not start the task",
              });
              subscriber.complete();
            });
        }),
        jev,
        input,
        !choiceContinuation,
      );
    const key = (name: string, value: unknown) =>
      `${requestKey}:${name}:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
    const browserAbort = new AbortController();
    const tools = [
      ...forAgUi(
        computerTools(this.service.computer, this.service.files, this.owner, `chat:${requestKey}`),
      ),
      ...forAgUi(mcpTools()),
      ...forAgUi(
        chatToolsOnDemand({
          service: this.service,
          owner: this.owner,
          threadId: input.threadId,
          requestKey,
          key,
          signal: browserAbort.signal,
          // 跨语言兜底要用用户原话，所以按需从本轮输入里取（不把消息塞进工具构造参数）
          userText: () => lastUserText(input.messages),
          // JEV：把"读过哪些证据"记下来，present_choices 才能校验来源
          ...(jev
            ? {
                noteEvidence: (kind: "mail" | "web", id: string, text?: string) =>
                  jev.noteEvidence(this.owner, input.threadId, input.runId, kind, id, text),
              }
            : {}),
        }),
      ),
      ...(jev
        ? [
            presentChoicesTool(
              jev,
              this.owner,
              input.threadId,
              input.runId,
              browserAbort.signal,
              jevMode as "sample" | "live",
              latestText.trim() || undefined,
            ),
          ]
        : []),
    ];
    // 角色 + 长期记忆：两个引擎共用同一段（见 assistant-context.ts）。
    // 记忆按温度排序并受 token 预算约束，不再全量注入。
    // 拼提示词要读磁盘与库，所以按本文件既有模式放进 Observable 的异步 IIFE 里。
    return this.expireOnUserTurn(
      new Observable((subscriber) => {
        let agent: ReturnType<typeof tanstackAgent> | null = null;
        let subscription: { unsubscribe(): void } | undefined;
        void (async () => {
          // 剧本模式按会话读，不读全局开关：同一台运行时上，
          // 一条会话在写剧本、另一条在跑 agent 任务，是常态。
          // 开关与「客户端能渲染哪些分区」必须同源读，否则会出现错配。
          const { storyMode, zones } = await resolveStoryConfig(
            this.service.db,
            this.owner,
            input.threadId,
            this.config.storyMode,
          );
          const assistant = await loadAssistantContext(this.service, this.owner, {
            storyMode,
            zones: zonesForNames(zones, enabledOptionalZones()),
          });
          agent = tanstackAgent({
            model: modelSpec(this.config.model),
            maxSteps: 10,
            stepLimitNote:
              "I reached my step limit for this reply before finishing. Say “continue” and I’ll pick up where I left off.",
            // 剧本模式只写正文，不挂工具：37 个 schema 实测 35.5KB，

            // 占请求体六成，只会拖慢首字、诱使模型写景时突然去调工具。

            tools: storyMode ? [] : tools,

            prompt: `${chatInstructions()}${assistant.block}${jev ? jevInstructions() : ""}${computerInstructions}`,
          });
          subscription = agent
            .run({ ...input, tools: input.tools.filter((t) => t.name === "open_workspace") })
            .subscribe(subscriber);
        })();
        return () => {
          browserAbort.abort();
          agent?.abortRun();
          subscription?.unsubscribe();
        };
      }),
      jev,
      input,
      !choiceContinuation,
    );
  }
  /**
   * A new user turn retires the current panel before the agent runs, so the durable head matches
   * the transcript (where any later user message makes earlier choices stale) even if the turn
   * then fails or is cancelled. The retiring turn may still refine that panel. Runs that resume
   * after a tool result are not new turns.
   */
  private expireOnUserTurn(
    source: Observable<BaseEvent>,
    jev: JevService | null,
    input: RunAgentInput,
    enabled: boolean,
  ): Observable<BaseEvent> {
    if (!jev || !enabled || input.messages.at(-1)?.role !== "user") return source;
    return new Observable((subscriber) => {
      let cancelled = false;
      let subscription: { unsubscribe(): void } | undefined;
      void (async () => {
        try {
          const head = await jev.headSnapshot(this.owner, input.threadId);
          // A false result means another run already replaced the head; that newer state wins.
          if (head) await jev.expireIfUnchanged(this.owner, input.threadId, head, input.runId);
        } catch {
          if (!cancelled) {
            subscriber.next({
              type: EventType.RUN_ERROR,
              message: "Could not update earlier choices. Please retry.",
            });
            subscriber.complete();
          }
          return;
        }
        if (cancelled) return;
        subscription = source.subscribe(subscriber);
      })();
      return () => {
        cancelled = true;
        subscription?.unsubscribe();
      };
    });
  }
  private async sample(prompt: string, key: string, threadId?: string) {
    if (/show.*calendar|what.*calendar|plan my day/i.test(prompt)) {
      const w = await this.service.workspace.snapshot(this.owner);
      return {
        content: `Your local calendar has ${w.events.length} events. Open Calendar to see the details, or ask me to take care of a document.`,
      };
    }
    if (/what can|help|hello|^hi[!. ]*$/i.test(prompt) && prompt.length < 70)
      return {
        content:
          "What would you like to take off your plate? I can prepare the permission slip, keep an eye on a website, or organize your spending. For open-ended requests, connect a model in Apps.",
      };
    if (/permission|pdf|form/i.test(prompt)) {
      const w = await this.service.workspace.snapshot(this.owner);
      const mail = w.mail.find((m) => m.attachments.length && !/^Sent\b/i.test(m.label));
      if (!mail)
        return {
          content:
            "There isn’t an email with a PDF here yet. Open Mail and choose a document first.",
        };
      const task = await this.service.createTask(
        this.owner,
        {
          kind: "document",
          prompt,
          title: "Complete the permission slip",
          // 从聊天派出去的活要记住是哪条会话提的（审批与结果回原处）
          threadId,
          input: { messageId: mail.id },
        },
        key,
      );
      return {
        content:
          "I found the permission slip. I’ll prepare a copy and ask for the details I need. You can follow along here or come back when it’s ready for review.",
        task,
      };
    }
    const task = await this.service.createTask(
      this.owner,
      { kind: "agent", prompt: prompt || "Help with my next task", threadId },
      key,
    );
    return {
      content: `I’ve saved “${task.title}” in Activity. Connect a model to start this task; your request will be waiting.`,
      task,
    };
  }
}
