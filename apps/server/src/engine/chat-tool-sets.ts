/**
 * 聊天用的工具集：核心常驻 + 其余按需（对齐 Muse 的 lazily loaded tool namespaces）。
 *
 * 之前聊天每轮把 25 个工具连参数 schema 一起塞进请求（实测约 8000 tokens 固定开销），
 * 问一句「你好」也要付这笔钱。Muse 的做法是核心集常驻、工具命名空间懒加载：
 * 先给工具名，真要调了再读参数定义。
 *
 * 这里保留 8 个每轮都可能用到的基本能力，其余走 list_tools / call_tool —— 同一个
 * 咽喉（runToolCall），审批、审计、污点追踪照旧，不是后门。
 */
import { type ChatToolContext, chatTools } from "./chat-tools.ts";
import { toolsOnDemand } from "./tool-gateway.ts";
import type { NeutralTool } from "./tool-kit.ts";

/** 每轮常驻：读、搜、看页面、记忆、状态。 */
export const CHAT_CORE_TOOLS = [
  "search_web",
  "read_pages",
  "browse_web",
  // 浏览器的「看 + 动手」是一对，必须同时常驻：
  // 只给 browse_web（读正文）时，模型读不到结果就放弃改去搜网页了（实测）。
  "page_elements",
  "page_act",
  "search_mail",
  "read_mail_thread",
  "pool_mail",
  "search_history",
  "read_memory_file",
  "remember_fact",
  "agent_status",
  "save_document",
] as const;

export function chatToolsOnDemand(
  ctx: ChatToolContext,
  options: { core?: readonly string[] } = {},
): NeutralTool[] {
  const coreNames = new Set(options.core ?? CHAT_CORE_TOOLS);
  const all = chatTools(ctx);
  const core = all.filter((tool) => coreNames.has(tool.name));
  const rest = all.filter((tool) => !coreNames.has(tool.name));
  return toolsOnDemand({
    core,
    rest,
    context: { owner: ctx.owner, threadId: ctx.threadId },
  });
}
