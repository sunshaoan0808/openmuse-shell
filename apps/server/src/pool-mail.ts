/**
 * 邮箱池（HK VPS 上的 Hotmail/Outlook 账号池）。
 *
 * 应用自己的 search_mail 只连 Google；注册第三方服务时需要的是「一个能收码的临时地址」，
 * 所以单独走池子。远程脚本 /root/pool_mail.py 只用 refresh_token 换 Graph token 读信，
 * 不返回密码与令牌。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

const HOST = process.env.POOL_MAIL_HOST ?? "root@192.0.2.3";
const SSH_PORT = process.env.POOL_MAIL_PORT ?? "22";
const SCRIPT = process.env.POOL_MAIL_SCRIPT ?? "/root/pool_mail.py";

export type PoolAccount = { email: string; tag: string };
export type PoolMessage = {
  from: string;
  subject: string;
  date: string;
  preview: string;
  codes: string[];
};

/**
 * 连接复用：池子每查一个账号就起一次 ssh，握手占了大头（实测单次 2~40 秒）。
 * ControlMaster 复用一条连接，后续调用只付 Graph 的时间。
 */
const SSH_OPTS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=6",
  "-o",
  "ServerAliveInterval=10",
  "-o",
  "ControlMaster=auto",
  "-o",
  "ControlPath=/tmp/openmuse-pool-%r@%h:%p",
  "-o",
  "ControlPersist=120",
];

async function call<T>(args: string[], timeoutMs = 20_000): Promise<T> {
  const { stdout } = await run("ssh", [...SSH_OPTS, "-p", SSH_PORT, HOST, SCRIPT, ...args], {
    timeout: timeoutMs,
    maxBuffer: 1 << 20,
  });
  return JSON.parse(stdout) as T;
}

/** 随机挑几个可用地址（valid_status=1 且没被标记失效）。 */
export async function poolMailList(limit = 5): Promise<PoolAccount[]> {
  const out = await call<{ accounts?: PoolAccount[]; error?: string }>(["list", String(limit)]);
  if (out.error) throw new Error(out.error);
  return out.accounts ?? [];
}

/** 取某个地址的最新邮件，正文里的 6 位数字会被抽到 codes。 */
export async function poolMailMessages(
  email: string,
  options: { sender?: string; limit?: number; timeoutMs?: number } = {},
): Promise<PoolMessage[]> {
  const out = await call<{ messages?: PoolMessage[]; error?: string }>(
    ["messages", email, options.sender ?? "", String(options.limit ?? 5)],
    options.timeoutMs,
  );
  if (out.error) throw new Error(out.error);
  return out.messages ?? [];
}

/**
 * 在池子里按发件人/关键词搜一封邮件 —— 一次调用覆盖多个账号。
 *
 * 之前只有 `list` + `messages`，模型为了回答「池子里有没有某站的信」得逐个地址查，
 * 四五个账号就把聊天步数用完，最后被转成后台任务（实测 35 秒只回一句「转后台了」）。
 * 这里在服务端并发查，一次给结果。
 */
export type PoolSearchHit = PoolMessage & { email: string };

export async function poolMailSearch(
  options: { sender?: string; query?: string; accounts?: number; limitPerAccount?: number } = {},
): Promise<{ scanned: number; hits: PoolSearchHit[] }> {
  const accounts = await poolMailList(Math.min(Math.max(options.accounts ?? 6, 1), 12));
  const needle = (options.query ?? "").trim().toLowerCase();
  const results = await Promise.all(
    accounts.map(async (account) => {
      try {
        const messages = await poolMailMessages(account.email, {
          sender: options.sender,
          limit: options.limitPerAccount ?? 5,
          timeoutMs: 8_000,
        });
        return messages
          .filter((message) => {
            if (!needle) return true;
            const haystack = `${message.from} ${message.subject} ${message.preview}`.toLowerCase();
            return haystack.includes(needle);
          })
          .map((message) => ({ ...message, email: account.email }));
      } catch {
        return [] as PoolSearchHit[];
      }
    }),
  );
  return { scanned: accounts.length, hits: results.flat().slice(0, 20) };
}
