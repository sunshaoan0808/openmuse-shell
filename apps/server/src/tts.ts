/**
 * Fish Audio TTS 客户端（服务端）。
 *
 * key 读取顺序：
 *   1. FISH_API_KEY（openmuse/.env，600）
 *   2. ~/.hermes/secrets/fish.key（本机共用一把，Hermes 侧也读它）
 *
 * 模型：s3-pro-free 免费档（fair use）；付费档 s3-pro $15/百万 UTF-8 字节。
 * 返回 mp3 字节，由路由直接吐给客户端。
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const API = "https://api.fish.audio/v1/tts";

export class TtsError extends Error {
  constructor(
    message: string,
    readonly status = 502,
  ) {
    super(message);
    this.name = "TtsError";
  }
}

async function apiKey(): Promise<string> {
  const fromEnv = process.env.FISH_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  try {
    const key = (await readFile(join(homedir(), ".hermes/secrets/fish.key"), "utf8")).trim();
    if (key) return key;
  } catch {
    // 没有 key 文件就走下面的报错
  }
  throw new TtsError("未配置 FISH_API_KEY：写进 openmuse/.env 或 ~/.hermes/secrets/fish.key", 503);
}

export interface SpeakOptions {
  voice?: string;
  model?: string;
  signal?: AbortSignal;
}

export async function synthesize(text: string, options: SpeakOptions = {}): Promise<Uint8Array> {
  const trimmed = text.trim();
  if (!trimmed) throw new TtsError("text 不能为空", 400);
  if (trimmed.length > 5_000) throw new TtsError("一次最多 5000 字，请分段", 400);

  const key = await apiKey();
  const model = options.model ?? process.env.FISH_MODEL ?? "s3-pro-free";
  const body: Record<string, unknown> = { text: trimmed, format: "mp3" };
  if (options.voice?.trim()) body.reference_id = options.voice.trim();

  const response = await fetch(API, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      model,
    },
    body: JSON.stringify(body),
    signal: options.signal ?? AbortSignal.timeout(120_000),
  }).catch((error: unknown) => {
    throw new TtsError(
      `连不上 api.fish.audio：${error instanceof Error ? error.message : error}`,
      502,
    );
  });

  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    if (response.status === 401) throw new TtsError("Fish key 无效或已撤销（401）", 502);
    if (response.status === 402)
      throw new TtsError("Fish 余额不足（402），换 s3-pro-free 或充值", 402);
    throw new TtsError(`Fish 返回 ${response.status}：${detail}`, 502);
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength < 200) throw new TtsError("Fish 返回的不是音频（体积过小）", 502);
  return bytes;
}
