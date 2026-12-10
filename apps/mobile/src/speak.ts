import { type AudioPlayer, createAudioPlayer, setAudioModeAsync } from "expo-audio";
import * as FileSystem from "expo-file-system/legacy";

/**
 * 朗读：服务端合成（Fish Audio）→ 落到缓存文件 → 本机播放。
 *
 * 为什么不带语音参数就用默认音色：Muse 那边朗读也是一个按钮，不逼用户选音色。
 * 文本走查询串（GET），因为 FileSystem.downloadAsync 能直接把 mp3 写盘，
 * 不必把二进制搬进 JS 再编码（RN 上那条路又慢又容易炸内存）。
 */
const MAX_CHARS = 1_200;

let player: AudioPlayer | null = null;

export async function speakText(options: {
  apiUrl: string;
  token: string;
  text: string;
  voice?: string;
}): Promise<{ uri: string; spoken: number; truncated: boolean }> {
  const text = options.text.trim();
  if (!text) throw new Error("这条消息没有可朗读的内容");

  const spoken = text.slice(0, MAX_CHARS);
  const truncated = text.length > MAX_CHARS;
  const cacheKey = simpleHash(spoken + (options.voice ?? ""));
  const target = `${FileSystem.cacheDirectory ?? ""}tts-${cacheKey}.mp3`;

  const info = await FileSystem.getInfoAsync(target);
  if (!info.exists || (info.size ?? 0) < 200) {
    const url = `${options.apiUrl}/api/tts?text=${encodeURIComponent(spoken)}${
      options.voice ? `&voice=${encodeURIComponent(options.voice)}` : ""
    }`;
    const result = await FileSystem.downloadAsync(url, target, {
      headers: { Authorization: `Bearer ${options.token}` },
    });
    // downloadAsync 会把 4xx/5xx 的 JSON 也写进文件：按状态码和体积拦一道
    if (result.status !== 200) {
      await FileSystem.deleteAsync(target, { idempotent: true });
      throw new Error(
        result.status === 503 ? "还没有配置 Fish key" : `朗读失败（${result.status}）`,
      );
    }
  }

  await setAudioModeAsync({ playsInSilentMode: true, shouldPlayInBackground: false }).catch(
    () => {},
  );
  if (player) {
    try {
      player.remove();
    } catch {
      // 已经释放过就算了
    }
  }
  player = createAudioPlayer({ uri: target });
  player.play();
  return { uri: target, spoken: spoken.length, truncated };
}

export function stopSpeaking() {
  if (!player) return;
  try {
    player.pause();
    player.remove();
  } catch {
    // 释放失败不影响后续
  }
  player = null;
}

/** 仅用于缓存文件名：不是安全用途。 */
function simpleHash(input: string): string {
  let hash = 5381;
  for (let index = 0; index < input.length; index += 1) {
    hash = ((hash << 5) + hash + input.charCodeAt(index)) | 0;
  }
  return Math.abs(hash).toString(36);
}
