import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import {
  OPTIONAL_STORY_ZONE_NAMES,
  OPTIONAL_STORY_ZONES,
} from "../../../packages/domain/src/story-zones.ts";

/** .env keys whose file value loses to a different value already set in the environment. */
export function shadowedEnvKeys(
  file: Record<string, string | undefined>,
  env: Record<string, string | undefined> = process.env,
): string[] {
  return Object.keys(file).filter((key) => env[key] !== undefined && env[key] !== file[key]);
}

if (existsSync(".env")) {
  // loadEnvFile never overrides existing variables. A stale shell or system-wide value
  // (for example OPENAI_API_KEY) would otherwise silently replace the .env setting.
  const shadowed = shadowedEnvKeys(parseEnv(readFileSync(".env", "utf8")));
  process.loadEnvFile(".env");
  if (shadowed.length)
    console.warn(
      `[OpenMuse] Using ${shadowed.join(", ")} from the environment instead of .env. ` +
        (shadowed.length === 1
          ? "Unset it to use the .env value."
          : "Unset them to use the .env values."),
    );
}
process.env.DO_NOT_TRACK ??= "1";
process.env.COPILOTKIT_TELEMETRY_DISABLED ??= "true";

export interface Config {
  mode: "sample" | "live";
  port: number;
  host: string;
  publicUrl: string;
  dataDir: string;
  databaseUrl?: string;
  accessKey?: string;
  encryptionKey?: string;
  model?: string;
  jevMode?: "off" | "sample" | "live";
  typesafeApiKey?: string;
  jevModel?: string;
  agentBackend: "sample" | "model" | "agui";
  /** 对话引擎：自带（默认）或 Mastra（用于双引擎对比）。 */
  agentEngine?: "openmuse" | "mastra";
  agentUrl?: string;
  agentToken?: string;
  intelligenceApiKey?: string;
  intelligenceApiUrl?: string;
  intelligenceWsUrl?: string;
  googleClientId?: string;
  googleClientSecret?: string;
  googleRedirectUri: string;
  workerUrl?: string;
  workerToken?: string;
  /** APK 下载目录：设了才开放 /download/:file（用于把构建产物经公网反代发出去）。 */
  apkDistDir?: string;
  /** 自建 SearXNG 基地址（启用 JSON 输出后可直接当搜索后端）。 */
  searchUrl?: string;
  /** 官方搜索 API key 池（brave / tavily / serper / firecrawl），逐个失败轮换；空 = 只有抓取。 */
  searchApiKeys?: string[];
  searchProvider?: "brave" | "tavily" | "serper" | "firecrawl";
  taskWorkerEnabled?: boolean;
  computerEnabled?: boolean;
  /**
   * 工具拒绝名单（逗号分隔的 `TOOL_DENY_LIST`）：命中的工具连执行都不会执行，
   * 由 `tool-executor.ts` 的咽喉直接拦下，并回灌模型「不要重试同一个调用」。
   */
  toolDenyList?: string[];
  computerImage?: string;
  computerDeploymentId?: string;
  allowedOrigins: string[];
  trustProxy?: boolean;
  /** 剧本模式：让回复按分区标签输出。默认关 —— agent 模式不该被分区契约污染。 */
  storyMode?: boolean;
}

/** Pinned so live rankings do not shift when TypeSafe moves the `jev-latest` alias. */
export const defaultJevModel = "jev-1.13.0";

export const intelligenceKeyRequiredMessage =
  "OpenMuse requires CPK_INTELLIGENCE_API_KEY. " +
  "Run `npx copilotkit@latest login` and `npx copilotkit@latest project select`, " +
  "then set the generated server-only key. " +
  "See https://docs.copilotkit.ai/intelligence/connect-your-runtime";

export function required(name: string, message: string, value = process.env[name]): string {
  if (!value?.trim()) throw new Error(message);
  return value.trim();
}

export function assertApiDeploymentConfig(config: Config): void {
  // 自家垫片要求 API 与实时平面成对配置：只设一个会让另一半静默连到官方托管平台并挂住。
  if (Boolean(config.intelligenceApiUrl) !== Boolean(config.intelligenceWsUrl))
    throw new Error("INTELLIGENCE_API_URL and INTELLIGENCE_WS_URL must be set together");
}

/** Intelligence 是否启用：官方 key 或自家垫片地址任一存在即为启用。 */
export function intelligenceConfigured(config: Config): boolean {
  return Boolean(config.intelligenceApiKey ?? config.intelligenceApiUrl);
}

/** Accept a full worker URL, or host:port from a platform that omits the scheme. */
/** Accept a full worker URL, or host:port from a platform that omits the scheme. */
export function browserWorkerUrl(value?: string): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.includes("://") ? trimmed : `http://${trimmed}`;
}

// Provider SDKs retry transient failures before the response starts, with
// exponential backoff: OpenAI and Anthropic retry HTTP 408, 409, 429, 5xx and
// connection errors and honor retry-after; Gemini retries 408, 429, 500, 502,
// 503 and 504. Other 4xx responses such as 400, 401 and 403 fail on the first
// attempt, and a stream that fails after it starts is not retried. External
// writes never re-fire here: they are dispatched outside the model loop through
// reviewed, idempotency-keyed actions.
export const MODEL_MAX_RETRIES = 2;

/**
 * 模型规格统一成 `provider/model`。
 *
 * 两条路径对格式的要求不一样：mastra 自己解析（裸名也行），tanstack 的
 * `adapter()` **必须** 有 provider 前缀，否则直接抛
 * `Invalid model string "deepseek-v4.1-flash"`。
 *
 * 聊天走 mastra 所以一直正常，任务 worker 走 tanstack 就死在这一句上 ——
 * 表现为「委派出去的 worker 启动失败了」。
 */
export function modelSpec(model: string | undefined): string {
  const raw = (model ?? "").trim();
  if (!raw) return "openai/unconfigured";
  return raw.includes("/") ? raw : `openai/${raw}`;
}

/**
 * 启用了哪些**可选**分区（P3 扩展路径的服务端开关）。
 *
 * 默认空 = 一个都不启用，行为与加 P3 之前完全一致。
 * 填了名字才进入白名单；名字必须是 OPTIONAL_STORY_ZONES 里注册过的，
 * 写错直接报错而不是静默忽略 —— 静默忽略会让人以为开了其实没开。
 */
export function optionalZones(raw = process.env.STORY_OPTIONAL_ZONES): string[] {
  const names = (raw ?? "")
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  if (!names.length) return [];
  const known = new Set(OPTIONAL_STORY_ZONE_NAMES);
  const unknown = names.filter((n) => !known.has(n));
  if (unknown.length)
    throw new Error(
      `STORY_OPTIONAL_ZONES 里有未注册的分区: ${unknown.join(", ")}（可选: ${[...known].join(", ")}）`,
    );
  return [...new Set(names)];
}

/** 白名单里的名字 → 分区定义。给两个引擎共用（原来只在 agent.ts 里有一份）。 */
export function enabledOptionalZones(): typeof OPTIONAL_STORY_ZONES {
  const names = new Set(optionalZones());
  return OPTIONAL_STORY_ZONES.filter((z) => names.has(z.zone));
}
/**
 * 工具拒绝名单（`TOOL_DENY_LIST`，逗号分隔）。单独抽出来是给咽喉用的：
 * 工具每次调用都要读它，不能走 `readConfig()`（那会连带校验整个环境，坏配置里还会抛）。
 * 留空 = 不拦任何工具 = 与改造前一致。
 */
export function readToolDenyList(value = process.env.TOOL_DENY_LIST): string[] {
  return (value ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
}

export function readConfig(): Config {
  const mode = process.env.WORKSPACE_MODE ?? "sample";
  if (mode !== "sample" && mode !== "live")
    throw new Error("WORKSPACE_MODE must be sample or live");
  const backend = process.env.AGENT_BACKEND ?? (mode === "sample" ? "sample" : "model");
  if (backend !== "sample" && backend !== "model" && backend !== "agui")
    throw new Error("AGENT_BACKEND must be sample, model or agui");
  if (mode === "live" && backend === "sample")
    throw new Error("Live workspaces cannot use the sample agent");
  const jevMode = process.env.JEV_MODE ?? "off";
  if (jevMode !== "off" && jevMode !== "sample" && jevMode !== "live")
    throw new Error("JEV_MODE must be off, sample or live");
  const typesafeApiKey = process.env.TYPESAFE_API_KEY?.trim();
  if (jevMode === "live" && !typesafeApiKey)
    throw new Error("JEV_MODE=live requires a nonblank TYPESAFE_API_KEY");
  const port = Number(process.env.PORT ?? 8787);
  const publicUrl = process.env.PUBLIC_API_URL ?? `http://localhost:${port}`;
  const config: Config = {
    mode,
    port,
    host: process.env.HOST ?? "127.0.0.1",
    publicUrl,
    dataDir: resolve(process.env.DATA_DIR ?? ".openmuse"),
    databaseUrl: process.env.DATABASE_URL,
    accessKey: process.env.OPENMUSE_ACCESS_KEY,
    encryptionKey: process.env.TOKEN_ENCRYPTION_KEY,
    model: process.env.MODEL,
    jevMode,
    typesafeApiKey,
    jevModel: process.env.JEV_MODEL?.trim() || defaultJevModel,
    agentBackend: backend,
    agentEngine: process.env.AGENT_ENGINE === "mastra" ? "mastra" : "openmuse",
    agentUrl: process.env.AGENT_URL,
    agentToken: process.env.AGENT_TOKEN,
    intelligenceApiKey: process.env.CPK_INTELLIGENCE_API_KEY?.trim() || undefined,
    intelligenceApiUrl: process.env.INTELLIGENCE_API_URL?.trim() || undefined,
    intelligenceWsUrl: process.env.INTELLIGENCE_WS_URL?.trim() || undefined,
    googleClientId: process.env.GOOGLE_CLIENT_ID,
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
    googleRedirectUri: `${publicUrl}/api/google/callback`,
    workerUrl: browserWorkerUrl(process.env.BROWSER_WORKER_URL),
    workerToken: process.env.WORKER_TOKEN,
    apkDistDir: process.env.APK_DIST_DIR?.trim() || undefined,
    searchUrl: process.env.SEARCH_URL?.trim() || undefined,
    searchApiKeys: [
      ...(process.env.SEARCH_API_KEYS ?? "").split(","),
      process.env.SEARCH_API_KEY ?? "",
      ...(process.env.FIRECRAWL_API_KEYS ?? "").split(","),
      // 大批量的 key 用文件：SEARCH_API_KEYS_FILE 指向 600 权限的文件，一行一把
      ...(process.env.SEARCH_API_KEYS_FILE ?? "")
        .split(",")
        .map((file) => file.trim())
        .filter(Boolean)
        .flatMap((file) => (existsSync(file) ? readFileSync(file, "utf8").split(/\s+/) : [])),
    ]
      .map((key) => key.trim())
      .filter(Boolean)
      .filter((key, index, all) => all.indexOf(key) === index),
    searchProvider: ["brave", "tavily", "serper", "firecrawl"].includes(
      process.env.SEARCH_PROVIDER ?? "",
    )
      ? (process.env.SEARCH_PROVIDER as "brave" | "tavily" | "serper" | "firecrawl")
      : undefined,
    taskWorkerEnabled: process.env.TASK_WORKER_ENABLED !== "false",
    computerEnabled: process.env.COMPUTER_ENABLED === "true",
    // 拒绝名单：留空 = 不拦任何工具（与改造前一致）。要拦就写 TOOL_DENY_LIST=run_shell,xxx
    toolDenyList: readToolDenyList(),
    computerImage: process.env.COMPUTER_IMAGE ?? "openmuse-computer:local",
    computerDeploymentId: process.env.COMPUTER_DEPLOYMENT_ID,
    allowedOrigins: (
      process.env.ALLOWED_ORIGINS ?? "http://localhost:8081,http://127.0.0.1:8081"
    ).split(","),
    // Only trust X-Forwarded-For/X-Real-IP when the deployment is known to sit
    // behind a proxy that sets them; otherwise a direct caller can spoof them.
    trustProxy: process.env.TRUST_PROXY === "true",
    storyMode: process.env.STORY_MODE === "true",
  };
  if (
    mode === "live" &&
    (!config.accessKey || config.accessKey.length < 24 || !config.encryptionKey)
  )
    throw new Error(
      "Live mode requires OPENMUSE_ACCESS_KEY (24+ characters) and TOKEN_ENCRYPTION_KEY (32-byte base64)",
    );
  if (mode === "sample" && !["127.0.0.1", "localhost", "::1"].includes(config.host))
    throw new Error("Sample workspace is local-only. HOST must be a loopback address.");
  return config;
}
