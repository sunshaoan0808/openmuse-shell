/**
 * 核心集常驻 + 其余工具按需发现（T2，对齐 Muse 的做法）。
 *
 * 背景：任务路径原来靠 `SANDBOX_TOOL_NAMES` 这份编译期白名单决定能看见哪些工具，
 * 加一个工具就要改代码 + 重启，而且模型看不到的能力只会回一句「工具不存在」。
 * Muse 是核心集常驻、其余在运行时 `listTools` 发现。
 *
 * 这里做同样的分工：
 * - `core`：每轮都塞进请求，覆盖「读、搜、看页面」这类一定会用到的基本能力；
 * - `rest`：不进 schema，只通过 `list_tools` 暴露说明，用 `call_tool` 执行。
 *
 * `call_tool` 走的是同一个咽喉（`runToolCall`），审批、审计、污点追踪、等待授权
 * 全部照旧生效 —— 它只是换了个入口，不是开后门。
 */
import { z } from "zod";
import { runToolCall, type ToolCallContext } from "./tool-executor.ts";
import type { NeutralTool } from "./tool-kit.ts";

/** 参数形状的粗略说明：键名 + zod 类型名，够模型拼出调用。 */
function describeParameters(schema: unknown): Record<string, string> {
  const shape = (schema as { shape?: Record<string, unknown> }).shape;
  if (!shape) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(shape).slice(0, 12)) {
    const type = (value as { _def?: { typeName?: string } })?._def?.typeName;
    out[key] = type ? type.replace(/^Zod/, "").toLowerCase() : "any";
  }
  return out;
}

export function toolsOnDemand(options: {
  core: readonly NeutralTool[];
  rest: readonly NeutralTool[];
  context: ToolCallContext;
}): NeutralTool[] {
  const { core, rest, context } = options;
  const index = new Map<string, NeutralTool>();
  for (const item of [...core, ...rest]) index.set(item.name, item);

  const listTool = {
      name: "list_tools",
      action: "read_only",
      description:
        "列出这次任务还能用的其它工具（名称、说明、参数）。需要核心能力之外的动作（点页面、取验证码、存文档、git…）时先调它，拿到名字后再用 call_tool 执行。可选 query 过滤。",
      parameters: z.object({ query: z.string().trim().max(100).optional() }),
      execute: async ({ query }: { query?: string }) => {
        const q = (query ?? "").trim().toLowerCase();
        const matched = rest.filter(
          (tool) =>
            !q ||
            tool.name.toLowerCase().includes(q) ||
            tool.description.toLowerCase().includes(q),
        );
        return {
          total: matched.length,
          tools: matched.slice(0, 30).map((tool) => ({
            name: tool.name,
            description: tool.description.slice(0, 280),
            parameters: describeParameters(tool.parameters),
          })),
        };
      },
    } as unknown as NeutralTool;

  const callTool = {
    name: "call_tool",
      action: "read_only",
      description:
        "执行 list_tools 里看到的工具。name 用工具原名，args 按它的参数说明填。审批与审计照常生效：需要授权的调用会按任务路径等待用户批准。",
      parameters: z.object({
        name: z.string().trim().min(1).max(80),
        args: z.record(z.string(), z.unknown()).default({}),
      }),
      execute: async ({ name, args }: { name: string; args: Record<string, unknown> }) => {
        if (name === "call_tool" || name === "list_tools")
          return { error: "不要嵌套调用 list_tools / call_tool。" };
        const target = index.get(name);
        if (!target) return { error: `没有这个工具：${name}。先调 list_tools 看可用清单。` };
        // 同一个咽喉：风险判定、审批、等待授权、审计都在里面。
        return runToolCall(target, args, context);
      },
    } as unknown as NeutralTool;

  return [...core, listTool, callTool];
}
