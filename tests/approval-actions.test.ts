/**
 * P1 审批分级：动作类型 → 风险的映射，以及工具的声明完整性。
 *
 * 这层要守住三件事：
 *   1. 映射只有一份（riskForAction），改一处就全生效
 *   2. 每个工具都有 action，不能有"忘了标 → 默认 safe"的漏网
 *   3. 已有风险行为不被悄悄改掉（等价性，有意变更逐条列明）
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  APPROVAL_ACTIONS,
  type ApprovalAction,
  actionNeedsApproval,
  isApprovalAction,
  riskForAction,
} from "../apps/server/src/engine/approvals.ts";
import { chatTools } from "../apps/server/src/engine/chat-tools.ts";
import { declaredRisk } from "../apps/server/src/engine/tool-executor.ts";

/** 只读上下文：构造工具表用，任何 execute 都不会被调用。 */
function toolTable() {
  const noop = () => {};
  const ctx = {
    owner: "test",
    threadId: "test",
    signal: new AbortController().signal,
    service: {} as never,
    key: () => "k",
    secrets: undefined,
    noteEvidence: async () => {},
    userText: () => "",
    onActivity: noop,
    pushActivity: noop,
  } as never;
  return chatTools(ctx);
}

test("动作到风险的映射逐条固定", () => {
  const expected: Record<ApprovalAction, string> = {
    read_only: "safe",
    read_private: "moderate",
    local_write: "moderate",
    external_write: "sensitive",
    purchase: "sensitive",
    credential: "sensitive",
    egress: "sensitive",
  };
  assert.deepEqual(
    Object.keys(expected).sort(),
    [...APPROVAL_ACTIONS].sort(),
    "映射表与 APPROVAL_ACTIONS 必须一一对应，新增动作必须同时给映射",
  );
  for (const [action, risk] of Object.entries(expected)) {
    assert.equal(riskForAction(action as ApprovalAction), risk, `${action} 应映射为 ${risk}`);
  }
});

test("花钱、碰凭据、外发一律需要审批", () => {
  for (const action of ["external_write", "purchase", "credential", "egress"] as const) {
    assert.equal(actionNeedsApproval(action), true, `${action} 必须需要审批`);
  }
  // 反向：这三类绝不能被判成不需要审批
  for (const action of ["read_only", "read_private", "local_write"] as const) {
    assert.equal(actionNeedsApproval(action), false, `${action} 不应触发审批`);
  }
});

test("isApprovalAction 只认合法值", () => {
  assert.equal(isApprovalAction("read_only"), true);
  assert.equal(isApprovalAction("purchase"), true);
  assert.equal(isApprovalAction("READ_ONLY"), false, "大小写不宽容");
  assert.equal(isApprovalAction("admin"), false);
  assert.equal(isApprovalAction(undefined), false);
  assert.equal(isApprovalAction(42), false);
});

test("每个工具都必须声明 action —— 不允许靠默认 safe 蒙混", () => {
  const tools = toolTable();
  assert.ok(tools.length >= 20, `工具表意外变小：${tools.length}`);
  const missing = tools.filter((t) => !(t as { action?: unknown }).action).map((t) => t.name);
  assert.deepEqual(missing, [], `这些工具缺 action：${missing.join(", ")}`);
  const invalid = tools
    .filter((t) => !isApprovalAction((t as { action?: unknown }).action))
    .map((t) => t.name);
  assert.deepEqual(invalid, [], `这些工具的 action 非法：${invalid.join(", ")}`);
});

test("显式 risk 压过 action 映射（保留给需要偏离默认的工具）", () => {
  assert.equal(declaredRisk({ name: "x", action: "read_only" } as never), "safe");
  assert.equal(declaredRisk({ name: "x", action: "credential" } as never), "sensitive");
  // 显式声明优先
  assert.equal(
    declaredRisk({ name: "x", action: "read_only", risk: "sensitive" } as never),
    "sensitive",
  );
  // 两者都没有 → safe（与改造前一致）
  assert.equal(declaredRisk({ name: "x" } as never), "safe");
});

test("工具的风险等级与改造前等价（有意变更逐条列明）", () => {
  // 基线取自 P1 之前（1aa282f）的实际声明值
  const baseline: Record<string, string> = {
    search_mail: "moderate",
    read_mail_thread: "moderate",
    // 新增（2026-12-07）：读池子里的验证码，和 search_mail 同级
    pool_mail: "moderate",
    browse_web: "safe",
    search_web: "safe",
    read_pages: "safe",
    delegate_task: "moderate",
    agent_status: "safe",
    create_goal: "moderate",
    save_document: "moderate",
    site_account: "sensitive",
    watch_page: "safe",
    read_image: "moderate",
    page_elements: "safe",
    page_act: "sensitive",
    look_page: "safe",
    remember_fact: "moderate",
    // 新增（2026-12-08）：读自己的历史对话，和 read_mail_thread 同级
    search_history: "moderate",
    read_memory_file: "moderate",
    git_commit: "moderate",
    git_push: "sensitive",
    workspace_list_files: "safe",
    workspace_read_file: "safe",
    workspace_write_file: "moderate",
    workspace_edit_file: "moderate",
  };
  // 有意改变：建监控会改本机状态，应进审计
  const intentional: Record<string, string> = { watch_page: "moderate" };

  const tools = toolTable();
  for (const tool of tools) {
    const before = baseline[tool.name];
    assert.ok(before, `基线里没有 ${tool.name} —— 新增工具要补进基线`);
    const after = declaredRisk(tool as never);
    const want = intentional[tool.name] ?? before;
    assert.equal(after, want, `${tool.name} 风险从 ${before} 变成了 ${after}`);
  }
});

test("sensitive 工具仍然需要审批（咽喉判定未退化）", () => {
  const tools = toolTable();
  const gated = tools
    .filter((t) => declaredRisk(t as never) === "sensitive")
    .map((t) => t.name)
    .sort();
  // 这三个是真正会改外部世界或碰凭据的
  assert.deepEqual(gated, ["git_push", "page_act", "site_account"]);
});
