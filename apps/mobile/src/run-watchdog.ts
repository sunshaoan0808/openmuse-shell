/**
 * 运行态看门狗判据（纯函数，便于单测）。
 *
 * 背景：跨境链路上聊天的长连接常被掐，而"流断了"**不一定**触发 onError
 * （服务端用 tee() 分了后台一支，回复照样落库、照样在会话里）。这种情况下客户端已经
 * 把回复捞回来了、界面也没报错，但 `agent.isRunning` 还挂着 true —— 于是
 * `flush()` 的守卫（`if (... || agent.isRunning) return`）把之后**每一条**消息都挡回去，
 * 消息永远停在「排队中」，服务端连一个 run 请求都收不到。
 *
 * 真机现场：第一条消息正常收到回复，第二条一直「排队中」；服务端日志里只有
 * `GET /api/agent` / `GET /api/workspace` 的轮询，没有任何 `POST .../run`。
 *
 * 判据用**服务端的 turn 记录**（它是权威）：服务端只在整条流消费完才把它写成终态，
 * 所以「客户端说在跑 + 服务端说已终态」就说明客户端的状态机漏了这一轮。
 */

/** 服务端 turn 的终态。`running` 不算。 */
const TERMINAL_STATUSES = new Set(["succeeded", "failed", "interrupted"]);

export function isTerminalTurnStatus(status: unknown): boolean {
  return typeof status === "string" && TERMINAL_STATUSES.has(status);
}

/**
 * 是否应当收回客户端的运行态。
 *
 * @param clientRunning `agent.isRunning`（客户端自己的状态机）
 * @param turnStatus    服务端最近一轮的状态
 */
export function shouldReclaimRun(clientRunning: boolean, turnStatus: unknown): boolean {
  return clientRunning === true && isTerminalTurnStatus(turnStatus);
}

/**
 * 宽限期：给"服务端已终态、客户端还差几秒把缓冲事件读完"留出余量，
 * 避免在正常收尾时误发停止请求。
 */
export const RECLAIM_GRACE_MS = 6000;

/** 服务端 turn 记录里看门狗关心的字段。 */
export interface ReclaimTurn {
  status?: string;
  userMessageId?: string;
  startedAt?: string;
}

/**
 * 这个终态是不是「我这一轮」的终态。
 *
 * 看门狗原来只看 `status`，于是**上一轮**的 succeeded 会把**刚开始的这一轮**当成
 * 「服务端已结束」，6 秒后发 stop 把正在生成的回答掐断（实测 73 字的情诗停在
 * 「卸钗松鬓」，服务端还把它记成 succeeded）。
 *
 * 判据：终态 + 同一条用户消息 + 开始时间不早于本轮。
 *
 * @param turn 服务端返回的最近一轮
 * @param currentMessageId 本轮发送的用户消息 id（`currentRunMessageId`）
 * @param runStartedAt 本轮开始时间（毫秒）
 */
export function isOwnedTerminalTurn(
  turn: ReclaimTurn | null | undefined,
  currentMessageId: string | null | undefined,
  runStartedAt: number,
): boolean {
  if (!turn || !isTerminalTurnStatus(turn.status)) return false;
  // 没有本地在跑的消息（例如冷启动）：可以按旧逻辑收回，避免卡死在「在跑」
  if (!currentMessageId) return true;
  if (turn.userMessageId !== currentMessageId) return false;
  const started = turn.startedAt ? Date.parse(turn.startedAt) : 0;
  if (started && runStartedAt && started < runStartedAt - 500) return false;
  return true;
}
