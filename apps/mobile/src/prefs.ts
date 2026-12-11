import * as FileSystem from "expo-file-system/legacy";

/**
 * 本机偏好（不占服务端字段）。
 *
 * 存文件而不是 AsyncStorage：项目里已经有 expo-file-system，
 * 少一个依赖少一个原生模块。
 */
export interface Prefs {
  /** 助手回完一条就自动朗读 */
  autoSpeak: boolean;
  /** 朗读用哪个音色；空 = 服务端默认 */
  voice: string;
}

const DEFAULTS: Prefs = { autoSpeak: false, voice: "" };
const FILE = `${FileSystem.documentDirectory ?? ""}prefs.json`;

let cache: Prefs | null = null;
const listeners = new Set<(prefs: Prefs) => void>();

export async function loadPrefs(): Promise<Prefs> {
  if (cache) return cache;
  try {
    const info = await FileSystem.getInfoAsync(FILE);
    if (!info.exists) return (cache = { ...DEFAULTS });
    const parsed = JSON.parse(await FileSystem.readAsStringAsync(FILE)) as Partial<Prefs>;
    cache = { ...DEFAULTS, ...parsed };
  } catch {
    cache = { ...DEFAULTS };
  }
  return cache;
}

export async function savePrefs(patch: Partial<Prefs>): Promise<Prefs> {
  const next = { ...(await loadPrefs()), ...patch };
  cache = next;
  for (const listener of listeners) listener(next);
  try {
    await FileSystem.writeAsStringAsync(FILE, JSON.stringify(next));
  } catch {
    // 写不进去也不影响本次会话，下次启动回落到默认值
  }
  return next;
}

export function subscribePrefs(listener: (prefs: Prefs) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
