/**
 * P0 验收：工具描述 A/B 对比。
 *
 * 只把「工具定义（name + description + JSON Schema）」喂给模型，让它挑工具、
 * 填参数 —— 不执行、不碰数据库。这样变量只剩描述文本本身。
 *
 * 用法：
 *   npx tsx scripts/dump-tool-descriptions.ts . > /tmp/tools_after.json
 *
 * 配合 docs/工具描述评测.md 使用：在两棵树上各导一份，
 * 同名同 schema 才可比，只有 description 该有差异。
 */
import { chatTools } from "../apps/server/src/engine/chat-tools.ts";
import { z } from "zod";

const root = process.argv[2];
if (!root) {
  console.error("用法: tsx tmp/p0_eval.ts <repo-root>");
  process.exit(1);
}

// 足够的假上下文：只为让 chatTools() 构造出工具表，任何 execute 都不会被调用
const noop = () => {};
const ctx = {
  owner: "eval",
  threadId: "eval",
  signal: new AbortController().signal,
  service: {} as never,
  key: (kind: string, args: unknown) => `${kind}:${JSON.stringify(args)}`,
  secrets: undefined,
  noteEvidence: async () => {},
  userText: () => "",
  onActivity: noop,
  pushActivity: noop,
} as never;

const tools = chatTools(ctx);

const table = tools.map((tool) => ({
  name: tool.name,
  description: tool.description,
  // zod 4 自带 toJSONSchema；失败就退化成「无参数」
  parameters: (() => {
    try {
      return z.toJSONSchema(tool.parameters as never, { io: "input" });
    } catch {
      return { type: "object", properties: {} };
    }
  })(),
}));

// 去掉 JSON Schema 里的 $schema 噪音
for (const t of table) {
  if (t.parameters && typeof t.parameters === "object") delete (t.parameters as never)["$schema"];
}

console.log(JSON.stringify(table, null, 2));
