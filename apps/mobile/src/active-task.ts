/**
 * 顶栏该显示哪个任务。
 *
 * 原来是一行 `data.tasks.find(waiting_*) || find(running)`：服务端按插入序返回，
 * `find` 命中的是最早那条 —— 于是几轮前遗留的 `waiting_input` 会长期占着顶栏，
 * 新起的运行中任务反而看不见（用户报的「悬浮栏停在之前的任务」就是这么来的）。
 *
 * 这里的取舍：
 * - 「等你确认」最优先（它挡着事），其次是「还缺信息」，最后才是「在跑」；
 * - 同优先级时先看是不是当前会话的任务，再看更新时间（新的优先）；
 * - 太老的「需要人」不算数：那多半是早就放弃的会话，留着只会一直骗人。
 */
import type { AgentTask } from "../../../packages/domain/src/agent";

/** 「等你确认」超过这么久还没处理，就别再顶在栏上。 */
const WAITING_APPROVAL_MAX_MS = 6 * 60 * 60 * 1000;
/** 「还缺信息」更短：多半是你已经走开的那一轮。 */
const WAITING_INPUT_MAX_MS = 2 * 60 * 60 * 1000;

const RANK: Record<string, number> = {
  // 「等你确认」是卡住的活，必须顶到最前。
  waiting_approval: 0,
  // 「在跑」优先于「还缺信息」：后者是你已经走开的那一轮，只是停在原地，
  // 把它顶在栏上会让真正在动的东西看不见 —— 用户报的就是这个。
  running: 1,
  waiting_input: 2,
};

export function pickActiveTask(
  tasks: readonly AgentTask[],
  options: { threadId?: string; now?: number } = {},
): AgentTask | undefined {
  const now = options.now ?? Date.now();
  const fresh = tasks.filter((task) => {
    const updated = Date.parse(task.updatedAt ?? "");
    if (Number.isNaN(updated)) return true;
    const age = now - updated;
    if (task.status === "waiting_approval") return age <= WAITING_APPROVAL_MAX_MS;
    if (task.status === "waiting_input") return age <= WAITING_INPUT_MAX_MS;
    return true;
  });
  return fresh
    .filter((task) => RANK[task.status] !== undefined)
    .sort((left, right) => {
      const byRank = RANK[left.status] - RANK[right.status];
      if (byRank) return byRank;
      const mine = (task: AgentTask) =>
        options.threadId && task.threadId === options.threadId ? 0 : 1;
      const byThread = mine(left) - mine(right);
      if (byThread) return byThread;
      return (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "");
    })[0];
}
