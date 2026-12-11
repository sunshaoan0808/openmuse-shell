/**
 * 记忆语义合并 —— 空闲时跑一次，把"说同一件事的不同表达"合并掉。
 *
 * 现有三层已覆盖：
 * - memory-dedupe.ts：形式归并（normalize 后逐字节比较）
 * - memory-sediment.ts：从对话提炼新记忆（调模型）
 * - memory-adjudicate.ts / memory-log.ts：保护用户手写、可回滚
 *
 * 这层做**语义层**合并：库里有「用户偏好中文回复」和「他要求用中文交流」两条，
 * 去重抓不到，但它们说的是同一件事。空闲时跑一次，把这类合并掉。
 */

import type { MemoryRecord } from "./memory-dedupe.ts";
import { isUserAuthored, protectedIds } from "./memory-adjudicate.ts";
import { appendMemoryLog, type MemoryLogWriter, type MemorySnapshot } from "./memory-log.ts";

/** 模型补全接口（测试里注入假实现）。 */
export interface CompleteFn {
  (prompt: string): Promise<{ text?: string; error?: string }>;
}

/** 记忆存储接口（复用 memory-dedupe 的 MemoryStore，再加 get 用于日志回滚时读单条）。 */
export interface ConsolidateStore {
  list<T = Record<string, unknown>>(owner: string, kind: string): Promise<T[]>;
  put<T extends { id: string }>(owner: string, kind: string, value: T): Promise<T>;
  remove(owner: string, kind: string, id: string): Promise<void>;
  get<T = Record<string, unknown>>(owner: string, kind: string, id: string): Promise<T | null>;
}

/** 合并计划的单组：keep 那条留下，merge 里的被并入并删除，text 是合并后的文本。 */
export interface ConsolidateGroup {
  keep: string;
  merge: string[];
  text: string;
}

/** 合并计划整体。 */
export type ConsolidatePlan = ConsolidateGroup[];

/** consolidateMemories 所需的依赖（方便测试注入）。 */
export interface ConsolidateDeps {
  /** 单次补全，默认走环境变量的 OpenAI 兼容端点；测试里注入假实现。 */
  complete?: CompleteFn;
  /** 记忆日志出口；不传就不写日志（生产传 Store）。 */
  logSink?: MemoryLogWriter;
}

/** 上次运行状态记录（存 records 表 kind='memory-consolidate-state'）。 */
export interface ConsolidateState {
  lastRunAt: string;
  lastMemoryCount: number;
}

/** 最小记忆数：少于这个不跑。 */
export const MIN_MEMORIES_TO_RUN = 12;
/** 最小间隔：距上次运行不足这个时间不跑。 */
export const MIN_INTERVAL_MS = 10 * 60_000; // 10 分钟
/** 新增阈值：自上次以来新增不足这个条数不跑。 */
export const MIN_NEW_MEMORIES = 8;
/** 单组最多合并条数。 */
export const MAX_PER_GROUP = 6;
/** 一次最多合并组数。 */
export const MAX_GROUPS = 20;
/** 提示词里记忆全文总长上限（字符）。 */
export const MAX_PROMPT_CHARS = 8 * 1024;

/** 状态表的 kind 与 id。 */
const STATE_KIND = "memory-consolidate-state";
const STATE_ID = "last-run";

/**
 * 构造合并提示词。
 * 纯函数，输入 `{id, text}[]`，输出提示词字符串。
 * 要求模型只回 JSON：`[{"keep":"<id>","merge":["<id>",...],"text":"<合并后的文本>"}]`
 * 明确：**只合并语义相同的事实**；拿不准就不要合并；不要编造新内容。
 */
export function buildConsolidatePrompt(memories: { id: string; text: string }[]): string {
  if (memories.length === 0) return "[]";

  // 截断控制：超过 8KB 只取前面的，并在提示词里标注
  let totalChars = 0;
  const lines: string[] = [];
  let truncated = false;

  for (const memory of memories) {
    const line = `- ${memory.id.slice(0, 12)}  ${memory.text}`;
    if (totalChars + line.length > MAX_PROMPT_CHARS) {
      truncated = true;
      break;
    }
    lines.push(line);
    totalChars += line.length;
  }

  const known = lines.join("\n");
  const truncationNote = truncated
    ? `\n\n（提示词长度限制，仅列出前 ${lines.length} 条 / 共 ${memories.length} 条记忆）`
    : "";

  return [
    "你在做长期记忆的语义合并：把**说同一件事的不同表达**合并成一条。",
    "",
    "原则：",
    "1. **只合并语义相同的事实**——比如「用户偏好中文回复」与「他要求用中文交流」是同一件事；",
    "   「喜欢喝美式」与「喜欢喝拿铁」是两件事，不能合并。",
    "2. **拿不准就不要合并**——宁可留着近重复，也别把不同事实强行合成一条。",
    "3. **不要编造新内容**——合并后的文本必须只用原文里已有的信息，不能凭空冒出新专有名词、新数字、新实体。",
    "4. **用户亲手写的条目（含 `<!-- locked -->` 标记）只能作为 keep，不能被合并掉**。",
    "",
    "已有记忆（开头是短标识，合并时引用它）：",
    known,
    truncationNote,
    "",
    '只输出 JSON 数组，不要解释、不要 Markdown 代码块：',
    '[{"keep":"<id>","merge":["<id>",...],"text":"<合并后的文本>"}]',
    "",
    "示例：",
    '[{"keep":"abc123...","merge":["def456...","ghi789..."],"text":"用户偏好中文回复"}]',
    "",
    "若没有任何可合并的，输出空数组 `[]`。",
  ].join("\n");
}

/**
 * 解析并校验模型返回的合并计划。
 * 纯函数，校验：
 * - 只接受已知 id；`keep` 必须在 `merge` 里或单独存在
 * - 合并后的 text 不能引入原文没有的专有名词（复用 memory-sediment.ts 的 inventedChars 思路）
 * - 单组最多 6 条，一次最多 20 组；不合法直接丢弃该组（不要整批失败）
 */
export function parseConsolidatePlan(
  raw: string,
  knownIds: string[],
  memories: { id: string; text: string }[],
): ConsolidatePlan {
  if (!raw?.trim()) return [];

  let parsed: unknown;
  try {
    // 剥代码块
    const withoutFence = raw.replace(/```(?:json)?/gi, "").trim();
    const start = withoutFence.indexOf("[");
    const end = withoutFence.lastIndexOf("]");
    if (start === -1 || end <= start) return [];
    parsed = JSON.parse(withoutFence.slice(start, end + 1));
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) return [];

  const knownSet = new Set(knownIds);
  const textById = new Map(memories.map((m) => [m.id, m.text]));
  const validGroups: ConsolidateGroup[] = [];

  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;

    const keep = (item as { keep?: unknown }).keep;
    const merge = (item as { merge?: unknown }).merge;
    const text = (item as { text?: unknown }).text;

    if (typeof keep !== "string" || typeof text !== "string") continue;
    if (!Array.isArray(merge) || !merge.every((m) => typeof m === "string")) continue;

    // 所有 id 必须是已知的
    const allIds = [keep, ...merge];
    if (!allIds.every((id) => knownSet.has(id))) continue;

    // keep 必须在 merge 里或单独存在（即 merge 可以为空，但 keep 必须是已知 id）
    // 已知 id 已经在上面校验过了

    // 单组最多 6 条（keep + merge.length <= 6）
    if (allIds.length > MAX_PER_GROUP) continue;

    // 合并后的 text 不能引入原文没有的"实义字"
    // 来源文本：keep 的原文 + 所有 merge 的原文
    const sourceTexts = allIds.map((id) => textById.get(id) ?? "").filter(Boolean);
    const invented = inventedChars(text, sourceTexts);
    if (invented.length > 0) continue;

    // 文本不能为空
    if (!text.trim()) continue;

    // 去重 merge（保留顺序，但去重）
    const seen = new Set<string>();
    const dedupedMerge = merge.filter((id) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });

    validGroups.push({ keep, merge: dedupedMerge, text: text.trim() });

    if (validGroups.length >= MAX_GROUPS) break;
  }

  return validGroups;
}

/**
 * 复用 memory-sediment.ts 的 inventedChars 逻辑：检查新文本里是否出现了源文本中没有的实义字。
 * 只拦"造实体"—— 出现源里没有的**实义字**才算（功能字如 的/了/是/在 免疫）。
 */
function inventedChars(nextText: string, sources: readonly string[]): string[] {
  const FUNCTION_CHARS = new Set(
    "的了是在我你他她它们和与把被就都也很会能要有不没吗呢吧给对从到之其于而且但所以这那".split(""),
  );

  const sourceChars = new Set<string>();
  for (const src of sources) {
    for (const ch of src) {
      sourceChars.add(ch);
    }
  }

  return [...new Set([...nextText])].filter(
    (ch) => /\p{Script=Han}/u.test(ch) && !FUNCTION_CHARS.has(ch) && !sourceChars.has(ch),
  );
}

/**
 * 应用合并计划：写合并结果、删被合并条目、写 memory-log。
 * - 保留 `keep` 那条，合并 `text`，`source` 记成 `consolidated:<id1>,<id2>…`
 * - 被合并的条目删除，但要先写 `memory-log`（回滚能力不能丢）
 * - 用户亲手写的条目（`isUserAuthored`）只能作为 `keep`，不能被删掉
 */
export async function applyConsolidatePlan(
  db: ConsolidateStore,
  owner: string,
  plan: ConsolidatePlan,
  logSink?: MemoryLogWriter,
): Promise<{
  merged: { kept: string; dropped: string[] }[];
  skippedByGuard: { dropped: string; keeper: string }[];
  logFailed?: boolean;
}> {
  // 先把所有涉及的记忆读出来（为了拿完整 data 写日志、判断 isUserAuthored）
  const allIds = new Set<string>();
  for (const group of plan) {
    allIds.add(group.keep);
    for (const id of group.merge) allIds.add(id);
  }

  const allMemories = await db.list<MemoryRecord>(owner, "memories");
  const memoryById = new Map(allMemories.map((m) => [m.id, m]));

  const protectedSet = protectedIds(allMemories);

  const merged: { kept: string; dropped: string[] }[] = [];
  const skippedByGuard: { dropped: string; keeper: string }[] = [];
  let logFailed = false;

  for (const group of plan) {
    const keeper = memoryById.get(group.keep);
    const toMerge = group.merge.map((id) => memoryById.get(id)).filter((m): m is MemoryRecord => m !== undefined);

    if (!keeper) continue; // 不该发生，parse 已校验

    // 保护检查：被合并的条目里如果有用户手写的，而 keeper 不是用户手写的，跳过该组
    // （用户手写只能当 keep，不能被删）
    const hasProtectedDrop = toMerge.some((m) => protectedSet.has(m.id) && !protectedSet.has(keeper.id));
    if (hasProtectedDrop) {
      for (const m of toMerge) {
        if (protectedSet.has(m.id) && !protectedSet.has(keeper.id)) {
          skippedByGuard.push({ dropped: m.id, keeper: keeper.id });
        }
      }
      continue;
    }

    // 写日志：被删条目的完整 data 作为 before 快照
    if (toMerge.length > 0 && logSink) {
      const beforeSnapshots: MemorySnapshot[] = toMerge.map((dropped) => ({
        id: dropped.id,
        data: dropped,
      }));
      const result = await appendMemoryLog(logSink, {
        action: "dedupe-merge",
        owner,
        before: beforeSnapshots,
        after: [],
        reason: `语义合并：${group.text}`,
      });
      if (result.logFailed) logFailed = true;
    }

    // 更新 keeper：合并 text，source 记成 consolidated:...
    const mergedIds = [keeper.id, ...group.merge].join(",");
    const updatedKeeper: MemoryRecord = {
      ...keeper,
      text: group.text,
      source: `consolidated:${mergedIds}`,
      updatedAt: new Date().toISOString(),
    };
    await db.put(owner, "memories", updatedKeeper);

    // 删除被合并的条目
    for (const m of toMerge) {
      await db.remove(owner, "memories", m.id);
    }

    merged.push({ kept: keeper.id, dropped: group.merge });
  }

  return { merged, skippedByGuard, ...(logFailed ? { logFailed } : {}) };
}

/**
 * 读取上次运行状态。
 */
async function getLastState(db: ConsolidateStore, owner: string): Promise<ConsolidateState | null> {
  const state = await db.get<ConsolidateState>(owner, STATE_KIND, STATE_ID);
  return state ?? null;
}

/**
 * 写入上次运行状态。
 */
async function setLastState(db: ConsolidateStore, owner: string, state: ConsolidateState): Promise<void> {
  await db.put(owner, STATE_KIND, { id: STATE_ID, ...state });
}

/**
 * 串起来的主入口：模型调用通过注入的 `complete(prompt)`，方便测试。
 * 条数 < 12 或距上次运行 < 10 分钟就跳过。
 * 自上次以来新增 < 8 条也跳过。
 */
export async function consolidateMemories(
  db: ConsolidateStore,
  owner: string,
  deps: ConsolidateDeps = {},
): Promise<{
  skipped?: string;
  merged?: { kept: string; dropped: string[] }[];
  skippedByGuard?: { dropped: string; keeper: string }[];
  logFailed?: boolean;
}> {
  const complete = deps.complete;
  const logSink = deps.logSink;

  // 1. 读所有记忆
  const allMemories = await db.list<MemoryRecord>(owner, "memories");
  if (allMemories.length < MIN_MEMORIES_TO_RUN) {
    return { skipped: `记忆条数 ${allMemories.length} < ${MIN_MEMORIES_TO_RUN}` };
  }

  // 2. 读上次运行状态
  const lastState = await getLastState(db, owner);
  const now = Date.now();

  if (lastState) {
    const lastRunAt = Date.parse(lastState.lastRunAt);
    if (!Number.isNaN(lastRunAt) && now - lastRunAt < MIN_INTERVAL_MS) {
      return { skipped: `距上次运行 ${Math.round((now - lastRunAt) / 60000)} 分钟 < 10 分钟` };
    }
    if (allMemories.length - lastState.lastMemoryCount < MIN_NEW_MEMORIES) {
      return { skipped: `自上次以来新增 ${allMemories.length - lastState.lastMemoryCount} 条 < ${MIN_NEW_MEMORIES} 条` };
    }
  }

  // 3. 准备提示词输入（只取 id 和 text）
  const promptInput = allMemories.map((m) => ({ id: m.id, text: m.text }));
  const prompt = buildConsolidatePrompt(promptInput);

  // 4. 调用模型
  if (!complete) {
    return { skipped: "未提供 complete 函数" };
  }

  const { text, error } = await complete(prompt);
  if (error || !text) {
    return { skipped: error ?? "模型没有返回内容" };
  }

  // 5. 解析并校验计划
  const knownIds = allMemories.map((m) => m.id);
  const plan = parseConsolidatePlan(text, knownIds, promptInput);
  if (plan.length === 0) {
    // 更新状态：即使没合并也要更新时间，避免频繁重试
    await setLastState(db, owner, { lastRunAt: new Date().toISOString(), lastMemoryCount: allMemories.length });
    return { skipped: "模型未返回可执行的合并计划" };
  }

  // 6. 应用计划
  const result = await applyConsolidatePlan(db, owner, plan, logSink);

  // 7. 更新状态
  // 以库里实际条数为准：算术相减在「有组被 guard 拦下 / 重复 id」时会算错
  const afterCount = (await db.list<MemoryRecord>(owner, "memories")).length;
  await setLastState(db, owner, { lastRunAt: new Date().toISOString(), lastMemoryCount: afterCount });

  return {
    merged: result.merged,
    skippedByGuard: result.skippedByGuard,
    ...(result.logFailed ? { logFailed: true } : {}),
  };
}

/** 供测试复位状态用。 */
export function resetConsolidateState(): void {
  // 这里不需要复位内存状态，因为状态存在数据库里
  // 如果需要可以添加内存缓存层，但当前设计直接读写 DB
}
