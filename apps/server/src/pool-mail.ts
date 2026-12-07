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

async function call<T>(args: string[]): Promise<T> {
  const { stdout } = await run(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-p", SSH_PORT, HOST, SCRIPT, ...args],
    { timeout: 45_000, maxBuffer: 1 << 20 },
  );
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
  options: { sender?: string; limit?: number } = {},
): Promise<PoolMessage[]> {
  const out = await call<{ messages?: PoolMessage[]; error?: string }>([
    "messages",
    email,
    options.sender ?? "",
    String(options.limit ?? 5),
  ]);
  if (out.error) throw new Error(out.error);
  return out.messages ?? [];
}
