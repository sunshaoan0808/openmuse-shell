/**
 * 交付证据的机器核对（照 OPC 的 acceptanceGate / deliverableCheck）。
 *
 * 背景：`finish_task` 现在强制要 evidence，但那是**模型的声明**——它写一句
 * 「文件已生成：/workspace/report.md」，我们照样标成功。实测出现过 key 一个没有、
 * 文件也没写的「假成功」。
 *
 * 这里只做一件小事：把能机器核对的那部分挑出来，核对不过就不许交付；
 * 核对不了（纯文字结论）就如实标成「未验证」，而不是假装通过。
 */

export type EvidenceKind = "path" | "url" | "command" | "text";

const PATH_HINT =
  /(^|[\s`"'（(：:，,、；;])((?:~|\.)?\/[\w./\-\u4e00-\u9fa5]+|[\w\-./\u4e00-\u9fa5]+\.(?:md|txt|pdf|docx?|xlsx?|pptx?|csv|json|png|jpe?g|mp3|mp4|zip|html|py|ts|tsx|js|sh))\b/;

const URL_HINT = /https?:\/\/[^\s"'）)]+/;

/** 证据行是什么类型（按「能不能机器核对」分）。 */
export function classifyEvidence(line: string): EvidenceKind {
  const text = line.trim();
  if (!text) return "text";
  if (URL_HINT.test(text)) return "url";
  if (PATH_HINT.test(text)) return "path";
  // `exit 0` / `HTTP 200` / `npm test 通过` 这类是命令结果，不是路径
  if (
    /^(exit|http|status|\$ |npm |node |python3? |curl |git )/i.test(text) ||
    /\bHTTP\s*\d{3}\b/i.test(text)
  )
    return "command";
  return "text";
}

/** 从一行证据里抽出路径（可能多个）；去掉反引号、行尾标点。 */
export function pathsIn(line: string): string[] {
  const out: string[] = [];
  // 先把 URL 整段抹掉：否则 https://a.com/b 里的 //a.com/b 会被当成路径
  const text = line.replace(URL_HINT, " ");
  const pattern =
    /((?:~|\.)?\/[\w./\-\u4e00-\u9fa5]+|[\w\-./\u4e00-\u9fa5]+\.(?:md|txt|pdf|docx?|xlsx?|pptx?|csv|json|png|jpe?g|mp3|mp4|zip|html|py|ts|tsx|js|sh))\b/g;
  for (const match of text.matchAll(pattern)) {
    const candidate = match[1].replace(/[`"'）)]+$/, "").trim();
    // 太短的（`a.md`）多半是噪声；域名里的斜杠已经在 url 分支里排除了
    if (candidate.length >= 4 && !out.includes(candidate)) out.push(candidate);
  }
  return out;
}

export interface EvidenceReview {
  /** 至少有一项能机器核对，且核对通过 */
  verified: boolean;
  paths: string[];
  urls: string[];
  /** 为什么没通过（给模型看的一句话） */
  reason?: string;
}

/** 纯逻辑部分：决定要核对什么、能不能算验证过。真实的文件存在性由调用方注入。 */
export function reviewEvidence(evidence: readonly string[]): EvidenceReview {
  const paths = evidence.flatMap(pathsIn);
  const urls = evidence.filter((line) => classifyEvidence(line) === "url");
  if (paths.length === 0) {
    return {
      verified: false,
      paths,
      urls,
      reason: "证据里没有可核对的产物路径（只有文字结论）",
    };
  }
  return { verified: true, paths: [...new Set(paths)], urls };
}

/** 路径必须落在工作区里：不接受 `../` 或绝对路径跑到别处。 */
export function withinWorkspace(path: string, workspace = "/workspace"): boolean {
  const normalized = path.replace(/\\/g, "/");
  if (normalized.includes("..")) return false;
  if (!normalized.startsWith("/")) return true; // 相对路径按工作区解析
  return normalized === workspace || normalized.startsWith(`${workspace}/`);
}

/** 生成「哪些路径不在」的检查脚本（一行一条 MISSING，避免 200 行里翻结果）。 */
export function presenceScript(paths: readonly string[]): string {
  return paths.map((path) => `[ -e ${JSON.stringify(path)} ] || echo "MISSING ${path}"`).join("; ");
}

/** 从检查脚本的 stdout 里取出缺失路径。 */
export function missingFrom(stdout: string): string[] {
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("MISSING "))
    .map((line) => line.slice("MISSING ".length).trim())
    .filter(Boolean);
}
