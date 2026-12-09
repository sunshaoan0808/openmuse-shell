import { defineTool } from "@copilotkit/runtime/v2";
import type { z } from "zod";
import type { ApprovalAction } from "./approvals.ts";
import {
  runToolCall,
  type ToolAssessment,
  type ToolCallContext,
  type ToolPolicy,
  type ToolRisk,
} from "./tool-executor.ts";

/**
 * 中性工具描述符：与具体 agent 框架无关。
 *
 * 背景：仓库里同一批工具要喂给两个引擎——自带的 AG-UI/tanstack 引擎（用 `defineTool`）
 * 与 Mastra 引擎（用 `createTool`）。此前工具直接用 `defineTool` 写死，Mastra 那边就拿不到。
 * 现在统一成这个形状：定义一次，两边各套一层外壳。
 *
 * 注意：本文件**不导入 Mastra**，避免自带引擎路径被拖上 Mastra 依赖图。
 */
export interface NeutralTool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  parameters: S;
  execute: (args: z.output<S>) => Promise<unknown>;
  /**
   * 静态风险等级。`sensitive` 的能力**默认不放行**（P0 没有审批入口），
   * 由 `tool-executor.ts` 的咽喉拦下并明确告诉模型别重试。
   *
   * 新工具优先声明 `action`，由 `riskForAction()` 换算，不必两个都写。
   */
  risk?: ToolRisk;
  /**
   * 动作类型：比 risk 更细，说明「这件事是什么性质」。
   * 声明了它就不必再写 `risk` —— 换算只有一份（`riskForAction`）。
   */
  action?: ApprovalAction;
  /** 会读到私有数据（邮箱正文、文件、截图…）：放行执行时给线程打污点（P1d 污点追踪）。 */
  readsPrivate?: boolean;
  /** 会把东西发出去（建号 / 提交表单 / 推远端…）：线程带污点时一律走审批（P1d）。 */
  outward?: boolean;
  /**
   * 这次调用要去往的目标（P2b §2.1）—— 如网页工具的域名。
   *
   * **必须是同步纯函数**：咽喉在授权判定那一步就要用它（比 `assess()` 更早），
   * 返回字符串 / 字符串数组 / null。不声明 = 这次调用不限定目标（= 改造前行为）。
   */
  targets?: (args: unknown) => unknown;
  /** 逐次评估：看这次调用具体对谁动手、结果会不会流出本机、要不要打码。 */
  assess?: (args: z.output<S>) => ToolAssessment | Promise<ToolAssessment>;
  /**
   * 审计上下文（owner / 会话号）。工具闭包里有，咽喉拿不到，所以由工具自己交出来；
   * 没交的就记 `-`，不影响执行。
   */
  context?: () => ToolCallContext;
}

/** 套回自带引擎的 `defineTool`（AG-UI / tanstack agent 用）。 */
export function forAgUi(tools: readonly NeutralTool[]) {
  return tools.map(instrument).map((tool) =>
    defineTool({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      execute: (args) => tool.execute(args as never),
    }),
  );
}

/** 参数摘要：只看键与截断值，够复盘"模型到底发了什么查询"，也不把大段内容灌进日志。 */
function summarize(args: unknown) {
  if (!args || typeof args !== "object") return "";
  return Object.entries(args as Record<string, unknown>)
    .slice(0, 6)
    .map(([key, value]) => {
      const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
      return `${key}=${(text ?? "").replace(/\s+/g, " ").slice(0, 200)}`;
    })
    .join(" ");
}

/** 结果摘要：键名 + 字节规模 + 结果条数/后端/错误，足以判断"工具给了什么"。 */
function describeResult(result: unknown) {
  if (!result || typeof result !== "object") return String(result).slice(0, 120);
  const record = result as Record<string, unknown>;
  const hints: string[] = [];
  if (typeof record.error === "string")
    hints.push(`error=${record.error.replace(/\s+/g, " ").slice(0, 150)}`);
  if (typeof record.backend === "string") hints.push(`backend=${record.backend}`);
  if (Array.isArray(record.results)) hints.push(`results=${record.results.length}`);
  if (Array.isArray(record.elements)) hints.push(`elements=${record.elements.length}`);
  if (Array.isArray(record.pages)) hints.push(`pages=${record.pages.length}`);
  if (typeof record.answer === "string")
    hints.push(`answer=${record.answer.replace(/\s+/g, " ").slice(0, 120)}`);
  let size = 0;
  try {
    size = JSON.stringify(result).length;
  } catch {
    size = 0;
  }
  return `${Object.keys(record).slice(0, 7).join(",")} ${size}B ${hints.join(" ")}`.trim();
}

/**
 * 工具调用留痕 **+ 咽喉收口**。
 *
 * 留痕：线上出现"答非所问"时，后台必须能复盘到**模型实际传的参数**与结果规模——
 * 否则只能靠猜（曾经真的猜不出来：会话不落库、日志也不记工具调用）。
 * 只打印参数摘要与规模，不回显完整内容。
 *
 * 收口：执行一律走 `runToolCall`（tool-executor.ts）。这里是**两个引擎唯一的共同出口**
 * （自带引擎经 `forAgUi`、Mastra 经 `forMastra`，两边都先过本函数），
 * 所以"没有工具能绕过咽喉"这件事只需要在这一处成立，不必去每个调用点重复。
 */
export function instrument<S extends z.ZodType>(tool: NeutralTool<S>): NeutralTool<S> {
  return {
    ...tool,
    // 与 risk / readsPrivate / outward 同一条路：原样透传，咽喉的授权判定才读得到目标。
    targets: tool.targets,
    execute: async (args) => {
      const started = Date.now();
      const summary = summarize(args);
      try {
        // 咽喉：拒绝名单 → 评估 → 拒批/放行 → 执行 → 打码 → 审计。
        // 没声明 risk/assess 的工具，这里等价于直接 `tool.execute(args)`：返回值原样、抛错原样。
        const result = await runToolCall(
          tool as unknown as ToolPolicy,
          args,
          tool.context?.() ?? {},
        );
        console.log(
          `[tool] ${tool.name} ${summary} → ${describeResult(result)} (${Date.now() - started}ms)`,
        );
        return result;
      } catch (error) {
        console.log(
          `[tool] ${tool.name} ${summary} → 抛错 ${error instanceof Error ? error.message.slice(0, 200) : String(error)} (${Date.now() - started}ms)`,
        );
        throw error;
      }
    },
  };
}
