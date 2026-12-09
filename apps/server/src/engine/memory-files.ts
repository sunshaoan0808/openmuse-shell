/**
 * 记忆文件化 —— 把库里的 claim 渲染成**人能直接打开读的文件**。
 *
 * Muse 那边记忆是一等公民：`MEMORY.md` 是索引，每天一个 `YYYY-MM-DD.md`，
 * 另有按视角分的专题文件，进提示词的只有索引，细节按需打开。
 *
 * 这里的分工要写清楚：
 *  - **库是唯一真源**（`kind='memories'`）。文件是渲染出来的视图，重建会覆盖；
 *    用户在聊天里改的是条目，所以不会丢。
 *  - 进提示词的只有 `MEMORY.md` 的索引（路径 + 条数 + 样例），细节靠
 *    `read_memory_file` 按需读，或 `search_history` 回原文。
 *  - 文件名只由日期与 kind 决定，重建是幂等的：同样的库 → 同样的文件。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, normalize, resolve, sep } from "node:path";
import type { MemoryStore } from "./memory-dedupe.ts";

/** 只依赖渲染需要的字段：库里的记忆与 API 的 AgentMemory 都能传进来。 */
export interface ClaimLike {
  text: string;
  createdAt?: string | null;
  kind?: unknown;
  threadId?: unknown;
  sourceMessageIds?: unknown;
  revisions?: unknown;
}

/** claim 的种类。库里可能没写，按事实处理。 */
export type ClaimKind = "fact" | "preference" | "decision" | "commitment";

const KIND_ALIASES: Record<string, ClaimKind> = {
  fact: "fact",
  事实: "fact",
  preference: "preference",
  prefer: "preference",
  偏好: "preference",
  喜好: "preference",
  decision: "decision",
  决定: "decision",
  结论: "decision",
  commitment: "commitment",
  承诺: "commitment",
  约定: "commitment",
};

const KIND_FILE: Record<ClaimKind, string> = {
  fact: "facts",
  preference: "preferences",
  decision: "decisions",
  commitment: "commitments",
};

const KIND_LABEL: Record<ClaimKind, string> = {
  fact: "事实",
  preference: "偏好",
  decision: "决定",
  commitment: "承诺",
};

export function claimKind(value: unknown): ClaimKind {
  const key = String(value ?? "")
    .trim()
    .toLowerCase();
  return KIND_ALIASES[key] ?? "fact";
}

/** 记忆文件根目录：默认在仓库 `data/memory/<owner>` 下（已 gitignore）。 */
export function memoryRoot(base?: string): string {
  return base ?? process.env.MEMORY_FILES_DIR ?? join(process.cwd(), "data", "memory");
}

export function ownerDir(owner: string, base?: string): string {
  const safe = owner.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(memoryRoot(base), safe);
}

/** 日期取 createdAt 的 UTC 日；没有就归到 unknown。 */
export function claimDay(claim: ClaimLike): string {
  const at = typeof claim.createdAt === "string" ? claim.createdAt : "";
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(at);
  return match ? match[1]! : "unknown";
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function provenance(claim: ClaimLike): string {
  const bits: string[] = [];
  const thread = typeof claim.threadId === "string" ? claim.threadId : "";
  if (thread) bits.push(`线程 ${thread}`);
  const ids = Array.isArray(claim.sourceMessageIds) ? claim.sourceMessageIds : [];
  if (ids.length) bits.push(`消息 ${ids.slice(0, 3).join(", ")}`);
  const revised = Array.isArray(claim.revisions) ? claim.revisions.length : 0;
  if (revised) bits.push(`改过 ${revised} 次`);
  return bits.join("；");
}

/** 一天的记忆文件。 */
export function renderDayFile(day: string, claims: readonly ClaimLike[]): string {
  const lines = claims
    .slice()
    .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")))
    .map((claim) => {
      const kind = KIND_LABEL[claimKind(claim.kind)];
      const from = provenance(claim);
      return `- ${oneLine(claim.text)} · ${kind}${from ? ` · ${from}` : ""}`;
    });
  return [`# ${day}`, "", `共 ${claims.length} 条。`, "", ...lines, ""].join("\n");
}

/** 一个专题（按 kind）的文件。 */
export function renderTopicFile(kind: ClaimKind, claims: readonly ClaimLike[]): string {
  const lines = claims
    .slice()
    .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")))
    .map((claim) => {
      const day = claimDay(claim);
      const from = provenance(claim);
      return `- ${oneLine(claim.text)}${day !== "unknown" ? ` · ${day}` : ""}${from ? ` · ${from}` : ""}`;
    });
  return [`# ${KIND_LABEL[kind]}`, "", `共 ${claims.length} 条。`, "", ...lines, ""].join("\n");
}

export interface MemoryIndex {
  text: string;
  total: number;
  days: { day: string; count: number }[];
  topics: { kind: ClaimKind; count: number }[];
}

/** 索引：只有路径与条数，不带正文 —— 进提示词的就是这一段。 */
export function renderMemoryIndex(claims: readonly ClaimLike[]): MemoryIndex {
  const byDay = new Map<string, number>();
  const byKind = new Map<ClaimKind, number>();
  for (const claim of claims) {
    const day = claimDay(claim);
    byDay.set(day, (byDay.get(day) ?? 0) + 1);
    const kind = claimKind(claim.kind);
    byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
  }
  const days = [...byDay.entries()]
    .map(([day, count]) => ({ day, count }))
    .sort((a, b) => b.day.localeCompare(a.day));
  const topics = ([...byKind.entries()] as [ClaimKind, number][])
    .map(([kind, count]) => ({ kind, count }))
    .sort((a, b) => b.count - a.count);

  const lines = [
    "# MEMORY",
    "",
    "> 这份索引由记忆条目渲染：改动条目请直接在聊天里说，重建会覆盖手改的文件。",
    "",
    `共 ${claims.length} 条，分布在 ${days.length} 天、${topics.length} 个专题。`,
    "",
    "## 按天",
    ...days.map((entry) => `- ${entry.day}.md — ${entry.count} 条`),
    "",
    "## 专题",
    ...topics.map(
      (entry) =>
        `- topics/${KIND_FILE[entry.kind]}.md — ${KIND_LABEL[entry.kind]} ${entry.count} 条`,
    ),
    "",
    "需要细节时用 read_memory_file 打开对应文件；要原话用 search_history。",
    "",
  ];
  return { text: lines.join("\n"), total: claims.length, days, topics };
}

/**
 * 进提示词的索引片段：只留按天/专题两行 + 用法，控制在几十行以内。
 * 没有记忆时返回空串（行为与未接入时一致）。
 */
export function memoryIndexBlock(claims: readonly ClaimLike[]): string {
  if (!claims.length) return "";
  const index = renderMemoryIndex(claims);
  const head = index.days
    .slice(0, 7)
    .map((entry) => `${entry.day}(${entry.count})`)
    .join("、");
  const topics = index.topics
    .map((entry) => `${KIND_LABEL[entry.kind]}(${entry.count})`)
    .join("、");
  const more = index.days.length > 7 ? " 等" : "";
  return (
    `\n\n【记忆档案】共 ${index.total} 条，按天：${head}${more}；专题：${topics}。` +
    "要细节用 read_memory_file 打开 memory/ 下的文件，要原话用 search_history。"
  );
}

export interface RebuildResult {
  dir: string;
  files: string[];
  total: number;
}

/**
 * 重建：把库里全部条目渲染成文件。幂等 —— 同样的库写出的内容逐字节相同。
 */
export async function rebuildMemoryFiles(
  store: Pick<MemoryStore, "list">,
  owner: string,
  options: { base?: string } = {},
): Promise<RebuildResult> {
  const claims = await store.list<ClaimLike>(owner, "memories");
  const dir = ownerDir(owner, options.base);
  await mkdir(join(dir, "topics"), { recursive: true });

  const byDay = new Map<string, ClaimLike[]>();
  const byKind = new Map<ClaimKind, ClaimLike[]>();
  for (const claim of claims) {
    const day = claimDay(claim);
    byDay.set(day, [...(byDay.get(day) ?? []), claim]);
    const kind = claimKind(claim.kind);
    byKind.set(kind, [...(byKind.get(kind) ?? []), claim]);
  }

  const written: string[] = [];
  for (const [day, rows] of byDay) {
    const name = `${day}.md`;
    await writeFile(join(dir, name), renderDayFile(day, rows), "utf8");
    written.push(name);
  }
  for (const [kind, rows] of byKind) {
    const name = `topics/${KIND_FILE[kind]}.md`;
    await writeFile(join(dir, name), renderTopicFile(kind, rows), "utf8");
    written.push(name);
  }
  const index = renderMemoryIndex(claims);
  await writeFile(join(dir, "MEMORY.md"), index.text, "utf8");
  written.push("MEMORY.md");

  return { dir, files: written.sort(), total: claims.length };
}

/** 允许 agent 打开的文件只能是记忆目录里的 .md，且不许越界。 */
export function resolveMemoryPath(owner: string, relative: string, base?: string): string {
  const root = resolve(ownerDir(owner, base));
  const cleaned = relative.replace(/^memory\//, "");
  if (!cleaned || cleaned.includes("\0")) throw new Error("路径为空");
  if (!cleaned.endsWith(".md")) throw new Error("只能读 .md 记忆文件");
  const target = resolve(root, normalize(cleaned));
  if (target !== root && !target.startsWith(root + sep)) throw new Error("不许读到记忆目录之外");
  return target;
}

export async function readMemoryFile(
  owner: string,
  relative: string,
  base?: string,
): Promise<{ path: string; content: string }> {
  const path = resolveMemoryPath(owner, relative, base);
  const content = await readFile(path, "utf8");
  return { path: relative, content: content.slice(0, 20_000) };
}

/** 确保目录里至少有一份索引（首次读之前先建一次）。 */
export async function ensureMemoryFiles(
  store: Pick<MemoryStore, "list">,
  owner: string,
  base?: string,
): Promise<void> {
  const dir = ownerDir(owner, base);
  try {
    await readFile(join(dir, "MEMORY.md"), "utf8");
  } catch {
    await rebuildMemoryFiles(store, owner, { base });
  }
  void dirname;
}
