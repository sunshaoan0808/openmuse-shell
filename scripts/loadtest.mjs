#!/usr/bin/env node
/**
 * 一键压测：连发聊天 + 并行任务 + 任务运行期间轮询。
 *
 *   node scripts/loadtest.mjs                      # 默认打本机 8787
 *   node scripts/loadtest.mjs --base https://...   # 打指定地址
 *   node scripts/loadtest.mjs --tasks 5 --chats 3
 *
 * 凭据只从环境变量或 .env 的 OPENMUSE_ACCESS_KEY 读，不写死、不打印。
 * 退出码：0 全绿；1 有失败（聊天报错 / 任务失败 / 出现 429）。
 */
import { readFileSync } from "node:fs";

function loadEnv() {
  const env = { ...process.env };
  try {
    for (const line of readFileSync(".env", "utf8").split("\n")) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
      if (match && !(match[1] in env)) env[match[1]] = match[2].trim();
    }
  } catch {
    // 没有 .env 就只靠环境变量
  }
  return env;
}

function args() {
  const out = { base: "", chats: 3, tasks: 3, pollMs: 1500, timeoutMs: 300_000 };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === "--base") out.base = value;
    else if (key === "--chats") out.chats = Number(value);
    else if (key === "--tasks") out.tasks = Number(value);
    else if (key === "--poll") out.pollMs = Number(value);
  }
  return out;
}

const env = loadEnv();
const options = args();
const BASE = (options.base || env.OPENMUSE_BASE_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
const KEY = env.OPENMUSE_ACCESS_KEY;

if (!KEY) {
  console.error("缺少 OPENMUSE_ACCESS_KEY（环境变量或 .env）");
  process.exit(1);
}

let token = "";
let rateLimited = 0;

async function call(path, { method = "GET", body, auth = true, timeoutMs = 60_000 } = {}) {
  const headers = { "content-type": "application/json" };
  if (auth && token) headers.authorization = `Bearer ${token}`;
  const started = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(BASE + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    if (response.status === 429) rateLimited += 1;
    const raw = await response.text();
    if (!response.ok && response.status !== 429) {
      throw new Error(`${method} ${path} → ${response.status} ${raw.slice(0, 120)}`);
    }
    return { status: response.status, raw, ms: performance.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

async function chat(tag, question, results) {
  const id = `u-${tag}-${Date.now()}`;
  const started = performance.now();
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
  };
  let firstText = null;
  const chunks = [];
  let error = "";
  try {
    const response = await fetch(`${BASE}/api/copilotkit/agent/default/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        threadId: `load-${tag}`,
        runId: `run-${id}`,
        messages: [{ id, role: "user", content: question }],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      }),
    });
    if (response.status === 429) rateLimited += 1;
    if (!response.body) throw new Error(`没有响应体（${response.status}）`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut = buffer.indexOf("\n\n");
      while (cut !== -1) {
        const frame = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("");
        if (data) {
          try {
            const event = JSON.parse(data);
            if (event.type === "TEXT_MESSAGE_CONTENT") {
              firstText = firstText ?? performance.now() - started;
              chunks.push(event.delta ?? "");
            } else if (event.type === "RUN_ERROR") {
              error = String(event.message ?? "").slice(0, 100);
            }
          } catch {
            // 非 JSON 帧忽略
          }
        }
        cut = buffer.indexOf("\n\n");
      }
    }
  } catch (cause) {
    error = `${cause.name}: ${cause.message}`.slice(0, 100);
  }
  results.push({
    tag,
    first: firstText,
    total: performance.now() - started,
    chars: chunks.join("").trim().length,
    error,
  });
  console.log(
    `  [${tag}] 首字 ${firstText ? (firstText / 1000).toFixed(1) + "s" : "-"} / 总 ${(
      (performance.now() - started) /
      1000
    ).toFixed(1)}s / ${chunks.join("").trim().length} 字${error ? " / " + error : ""}`,
  );
}

const QUESTIONS = [
  "用一句话介绍西安",
  "用一句话介绍成都",
  "用一句话介绍重庆",
  "用一句话介绍杭州",
  "用一句话介绍南京",
];

const TASKS = [
  ["一加一", "用中文回答：一加一等于几？只回数字。"],
  ["二加二", "用中文回答：二加二等于几？只回数字。"],
  ["三加三", "用中文回答：三加三等于几？只回数字。"],
  ["四加四", "用中文回答：四加四等于几？只回数字。"],
  ["五加五", "用中文回答：五加五等于几？只回数字。"],
];

const session = await call("/api/session", { method: "POST", body: { accessKey: KEY }, auth: false });
token = JSON.parse(session.raw).token;
console.log(`  目标 ${BASE}`);

console.log(`\n  ── A. 并发 ${options.chats} 条聊天（每 1 秒发一条）──`);
const chatResults = [];
await Promise.all(
  Array.from({ length: Math.min(options.chats, QUESTIONS.length) }, (_, index) =>
    new Promise((resolve) => setTimeout(resolve, index * 1000)).then(() =>
      chat(`Q${index + 1}`, QUESTIONS[index], chatResults),
    ),
  ),
);

console.log(`\n  ── B. 同时派 ${options.tasks} 个任务 ──`);
const created = [];
for (let index = 0; index < Math.min(options.tasks, TASKS.length); index += 1) {
  const [name, prompt] = TASKS[index];
  const response = await call("/api/agent/tasks", {
    method: "POST",
    body: {
      title: `压测${name}`,
      prompt,
      kind: "agent",
      threadId: `load-${name}-${Date.now()}`,
      input: {},
    },
  });
  const id = JSON.parse(response.raw).id;
  created.push({ name, id, at: performance.now() });
  console.log(`  派发 ${name} ${id.slice(0, 8)}`);
}

console.log(`\n  ── C. 任务期间轮询（每 ${options.pollMs}ms）──`);
const latencies = [];
const finished = new Map();
const deadline = performance.now() + options.timeoutMs;
while (performance.now() < deadline && finished.size < created.length) {
  for (const task of created) {
    if (finished.has(task.name)) continue;
    const response = await call(`/api/agent/tasks/${task.id}`);
    latencies.push(response.ms);
    const parsed = JSON.parse(response.raw);
    // 接口把任务包在 task 里（{"task":{...}}），兼容裸返回
    const data = parsed.task ?? parsed;
    if (["succeeded", "failed", "cancelled", "waiting_input"].includes(data.status)) {
      finished.set(task.name, { data, ms: performance.now() - task.at });
      console.log(
        `  ${task.name}: ${data.status} ${((performance.now() - task.at) / 1000).toFixed(0)}s  ${
          String(data.result ?? data.error ?? "")
            .replace(/\s+/g, " ")
            .slice(0, 40)
        }`,
      );
    }
  }
  const snapshot = await call("/api/agent?slim=1");
  latencies.push(snapshot.ms);
  await new Promise((resolve) => setTimeout(resolve, options.pollMs));
}

latencies.sort((a, b) => a - b);
const percentile = (p) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))];
const chatFailures = chatResults.filter((item) => item.error || item.chars === 0);
const taskFailures = [...finished.values()].filter((item) => item.data.status !== "succeeded");
const missing = created.length - finished.size;

console.log("\n  ── 汇总 ──");
console.log(`  聊天     ${chatResults.length - chatFailures.length}/${chatResults.length} 有回答`);
for (const failure of chatFailures) console.log(`    失败 ${failure.tag}: ${failure.error || "空回答"}`);
console.log(
  `  任务     ${finished.size - taskFailures.length}/${created.length} succeeded${missing ? `（${missing} 个超时未完成）` : ""}`,
);
for (const failure of taskFailures) console.log(`    失败 ${failure.data.title}: ${failure.data.error ?? ""}`);
console.log(
  `  轮询     ${latencies.length} 次  p50 ${percentile(0.5).toFixed(0)}ms  p95 ${percentile(0.95).toFixed(0)}ms  max ${latencies[latencies.length - 1].toFixed(0)}ms`,
);
console.log(`  429      ${rateLimited} 次`);

const failed = chatFailures.length + taskFailures.length + missing > 0 || rateLimited > 0;
process.exit(failed ? 1 : 0);
