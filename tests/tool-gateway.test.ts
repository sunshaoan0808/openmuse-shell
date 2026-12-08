/**
 * T2：核心集常驻 + 其余按需发现。
 *
 * 背景：任务路径原来用 `SANDBOX_TOOL_NAMES` 白名单决定可见工具，加一个就要改代码重启。
 * 现在核心集直接进 schema，其余通过 list_tools 暴露、call_tool 执行。
 * 这里钉住四件事：核心集原样透传、清单可过滤、执行真的落到目标工具、名字不对给明确错误。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { toolsOnDemand } from "../apps/server/src/engine/tool-gateway.ts";
import type { NeutralTool } from "../apps/server/src/engine/tool-kit.ts";

function fake(name: string, description: string): NeutralTool {
  return {
    name,
    description,
    action: "read_only",
    parameters: z.object({ text: z.string() }),
    execute: async (args: unknown) => ({ ran: name, args }),
  } as unknown as NeutralTool;
}

const core = [fake("workspace_read_file", "读工作区文件")];
const rest = [fake("pool_mail", "从邮箱池取验证码"), fake("page_act", "操作网页元素")];

test("核心集原样透传，并额外挂上两个发现工具", () => {
  const tools = toolsOnDemand({ core, rest, context: { owner: "o", threadId: "t" } });
  const names = tools.map((tool) => tool.name);
  assert.deepEqual(names, ["workspace_read_file", "list_tools", "call_tool"]);
});

test("list_tools 只列非核心工具，可按 query 过滤", async () => {
  const tools = toolsOnDemand({ core, rest, context: {} });
  const list = tools.find((tool) => tool.name === "list_tools")!;
  const all = (await list.execute({})) as { tools: { name: string; parameters: object }[] };
  assert.deepEqual(
    all.tools.map((item) => item.name),
    ["pool_mail", "page_act"],
  );
  assert.deepEqual(Object.keys(all.tools[0]!.parameters), ["text"]);
  const only = (await list.execute({ query: "验证码" })) as { tools: { name: string }[] };
  assert.deepEqual(
    only.tools.map((item) => item.name),
    ["pool_mail"],
  );
});

test("call_tool 落到目标工具并返回它的结果", async () => {
  const tools = toolsOnDemand({ core, rest, context: {} });
  const call = tools.find((tool) => tool.name === "call_tool")!;
  const out = await call.execute({ name: "page_act", args: { text: "click" } });
  assert.deepEqual(out, { ran: "page_act", args: { text: "click" } });
});

test("名字不对时给人话错误，而不是静默失败", async () => {
  const tools = toolsOnDemand({ core, rest, context: {} });
  const call = tools.find((tool) => tool.name === "call_tool")!;
  const out = (await call.execute({ name: "nope", args: {} })) as { error: string };
  assert.match(out.error, /没有这个工具/);
});

test("不许嵌套调用发现工具本身", async () => {
  const tools = toolsOnDemand({ core, rest, context: {} });
  const call = tools.find((tool) => tool.name === "call_tool")!;
  const out = (await call.execute({ name: "call_tool", args: {} })) as { error: string };
  assert.match(out.error, /不要嵌套/);
});
