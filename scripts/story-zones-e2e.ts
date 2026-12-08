/**
 * 剧本能力协商 + 分区扩展的端到端验证。
 *
 * 起一个真服务 + 一个假上游，把服务端**实际发给模型**的请求体截下来，验证：
 *   1. 客户端只上报两个分区 → 请求体里只有那两个
 *   2. 客户端不报能力（旧版本） → 请求体里四分区齐全
 *   3. 服务端开可选分区 + 客户端能渲染 → 请求体里多出那个分区
 *   4. 服务端开可选分区 + 客户端不报能力 → 旧客户端仍然只有四个
 *
 * 为什么不用日志：日志可以被删、可以没打；请求体是实打实发出去的，
 * 这才是「服务端真的按协商结果下发了」的证据。
 *
 *   npx tsx scripts/story-zones-e2e.ts
 *
 * 失败时退出码 1。
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";

const APP_PORT = 8807;
const FAKE_PORT = 8808;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const BASE_HEADERS = { "content-type": "application/json" };

const captured: string[] = [];
let failures = 0;
const fail = (msg: string) => {
  console.log(msg);
  failures++;
};

// ── 假上游：收请求、存下来、回一个合法的空回答 ──────────────────────
const fake = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    captured.push(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-fake",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "e2e-model",
        choices: [
          { index: 0, message: { role: "assistant", content: "好的" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  });
});
await new Promise<void>((r) => fake.listen(FAKE_PORT, "127.0.0.1", () => r()));

const child = spawn("node_modules/.bin/tsx", ["apps/server/src/index.ts"], {
  env: {
    ...process.env,
    PORT: String(APP_PORT),
    HOST: "127.0.0.1",
    WORKSPACE_MODE: "sample",
    OPENAI_BASE_URL: `http://127.0.0.1:${FAKE_PORT}/v1`,
    OPENAI_API_KEY: "sk-e2e-not-a-real-key",
    MODEL: "e2e-model",
    // 开可选分区：让 stats 进入服务端白名单（默认不设 = 一个都不开）
    STORY_OPTIONAL_ZONES: "stats",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (b: Buffer) => (log += b.toString()));
child.stderr.on("data", (b: Buffer) => (log += b.toString()));

try {
  const deadline = Date.now() + 40_000;
  for (;;) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.status < 500) break;
    } catch {}
    if (Date.now() > deadline) throw new Error("服务没起来");
    await new Promise((r) => setTimeout(r, 250));
  }
  console.log("  ✓ 服务与假上游已就绪");

  const login = await fetch(`${BASE}/api/session`, {
    method: "POST",
    headers: BASE_HEADERS,
    body: JSON.stringify({}),
  });
  const { token } = (await login.json()) as { token?: string };
  if (!token) throw new Error(`登录失败: ${login.status}`);
  const HEADERS = { ...BASE_HEADERS, authorization: `Bearer ${token}` };

  // 客户端只声明两个分区
  const tid = "p2-e2e-0000-0000-0000-000000000002";
  const patch = await fetch(`${BASE}/api/threads/${tid}`, {
    method: "PATCH",
    headers: HEADERS,
    body: JSON.stringify({ storyMode: true, zones: ["narrative", "actions"] }),
  });
  console.log(`  PATCH ${patch.status}`);

  const runRes = await fetch(`${BASE}/api/copilotkit/agent/default/run`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      threadId: tid,
      runId: "p2-e2e-run-0000-0000-0000-000000000002",
      messages: [{ id: "m1", role: "user", content: "测试" }],
      tools: [],
      context: [],
      state: {},
    }),
  });
  console.log(`  run → ${runRes.status} ${runRes.headers.get("content-type") ?? ""}`);
  const runBody = await runRes.text();
  console.log(`  run body: ${runBody.slice(0, 200).replace(/\s+/g, " ")}`);

  // 等假上游收到请求
  const wait = Date.now() + 20_000;
  while (!captured.length && Date.now() < wait) await new Promise((r) => setTimeout(r, 200));

  if (!captured.length) {
    console.log("  ✗ 假上游没收到请求");
    console.log(log.split("\n").slice(-12).join("\n"));
  } else {
    const body = captured[0];
    const has = (tag: string) => body.includes(tag);
    console.log(`  请求体 ${body.length} 字节`);
    console.log(`    <narrative>  ${has("<narrative>") ? "有" : "无"}`);
    console.log(`    <actions>    ${has("<actions>") ? "有" : "无"}`);
    console.log(`    <status>     ${has("<status>") ? "有 ← 不该有" : "无"}`);
    console.log(`    <thoughts>   ${has("<thoughts>") ? "有 ← 不该有" : "无"}`);
    const ok = has("<narrative>") && has("<actions>") && !has("<status>") && !has("<thoughts>");
    if (ok) console.log("  ✓ 能力协商生效：只下发了声明的两个分区");
    else fail("  ✗ 能力协商没生效");

    // ── 反向对照：旧客户端不报能力 → 必须拿全量（兼容承诺） ──────────
    const tid2 = "p2-e2e-0000-0000-0000-000000000003";
    await fetch(`${BASE}/api/threads/${tid2}`, {
      method: "PATCH",
      headers: HEADERS,
      body: JSON.stringify({ storyMode: true }), // 不传 zones
    });
    captured.length = 0;
    await fetch(`${BASE}/api/copilotkit/agent/default/run`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        threadId: tid2,
        runId: "p2-e2e-run-0000-0000-0000-000000000003",
        messages: [{ id: "m2", role: "user", content: "测试2" }],
        tools: [],
        context: [],
        state: {},
      }),
    }).catch(() => {});
    const wait2 = Date.now() + 20_000;
    while (!captured.length && Date.now() < wait2) await new Promise((r) => setTimeout(r, 200));
    if (!captured.length) {
      fail("  ✗ 对照用例：假上游没收到请求");
    } else {
      const b2 = captured[0];
      const all = ["narrative", "status", "thoughts", "actions"].every((z) =>
        b2.includes(`<${z}>`),
      );
      console.log(
        `  对照（未上报能力）请求体 ${b2.length} 字节 → 四分区齐全: ${all ? "是" : "否"}`,
      );
      if (all) console.log("  ✓ 旧客户端兼容：不报能力则下发全量");
      else fail("  ✗ 兼容性被破坏");
    }

    // ── P3：服务端开了可选分区，新旧客户端分别拿到什么 ──────────────
    const runOnce = async (tid: string, zones?: string[]) => {
      await fetch(`${BASE}/api/threads/${tid}`, {
        method: "PATCH",
        headers: HEADERS,
        body: JSON.stringify(zones ? { storyMode: true, zones } : { storyMode: true }),
      });
      captured.length = 0;
      await fetch(`${BASE}/api/copilotkit/agent/default/run`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({
          threadId: tid,
          runId: `run-${tid}`,
          messages: [{ id: "m", role: "user", content: "测试" }],
          tools: [],
          context: [],
          state: {},
        }),
      }).catch(() => {});
      const until = Date.now() + 20_000;
      while (!captured.length && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
      return captured[0] ?? "";
    };

    // 新客户端：声明了 stats
    const newBody = await runOnce("p3-e2e-0000-0000-0000-000000000004", [
      "narrative",
      "status",
      "thoughts",
      "actions",
      "stats",
    ]);
    console.log(`  新客户端请求体 ${newBody.length} 字节`);
    const newHasStats = newBody.includes("<stats>");
    console.log(`  新客户端（声明 stats）→ <stats>: ${newHasStats ? "有" : "无"}`);
    if (newHasStats) console.log("  ✓ 扩展路径通：服务端开了 + 客户端能渲染 → 下发");
    else fail("  ✗ 扩展路径不通：声明了却没下发");

    // 旧客户端：不报能力
    const oldBody = await runOnce("p3-e2e-0000-0000-0000-000000000005");
    console.log(`  旧客户端请求体 ${oldBody.length} 字节`);
    const oldHasStats = oldBody.includes("<stats>");
    console.log(`  旧客户端（不报能力）→ <stats>: ${oldHasStats ? "有 ← 不该有" : "无"}`);
    if (!oldHasStats) console.log("  ✓ 旧客户端不受影响：开了可选分区也收不到");
    else fail("  ✗ 旧客户端收到了渲染不了的分区");
  }
} finally {
  child.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 300));
  child.kill("SIGKILL");
  fake.close();
}
console.log(failures === 0 ? "\n  全部通过" : `\n  ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
