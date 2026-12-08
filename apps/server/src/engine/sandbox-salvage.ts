import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";

/**
 * 任务结束前，把沙箱工作区里**这一轮写出来的文件**捡回来。
 *
 * 起因：`workspace_write_file` 写的是任务沙箱，而任务到终态时 `destroySandbox` 会把目录一起删掉。
 * 结果任务报告「已写入 notes/task-check.md」、回读也成功，用户却在任何地方都找不到它
 * （2026-12-08 五种任务实测：5/5 succeeded，只有 4 个交付物拿得到）。
 *
 * 这里只捡文本文件：二进制（含 NUL 字节）跳过，单文件 ≤ 200KB、总量 ≤ 20 个，
 * 并跳过 node_modules / .git / 缓存目录 —— 目的是保住人写的东西，不是备份构建产物。
 */
export type SalvagedFile = {
  path: string;
  bytes: number;
  /** 文本文件给正文；二进制给 base64（PPT/PDF/图片这类交付物不能只留一句「已保存」） */
  content?: string;
  base64?: string;
  mime?: string;
};

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".cache",
  ".npm",
  "__pycache__",
  ".venv",
  "venv",
  "dist",
  "build",
  ".next",
]);

const MAX_FILES = 20;
const MAX_BYTES = 200_000;
const MAX_BINARY_BYTES = 8_000_000;

const BINARY_MIME: Record<string, string> = {
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  zip: "application/zip",
  csv: "text/csv",
  md: "text/markdown",
};
const MAX_DEPTH = 6;

export async function collectSalvageable(workspaceDir: string): Promise<SalvagedFile[]> {
  const out: SalvagedFile[] = [];
  await walk(workspaceDir, workspaceDir, 0, out);
  return out;
}

async function walk(root: string, dir: string, depth: number, out: SalvagedFile[]): Promise<void> {
  if (depth > MAX_DEPTH || out.length >= MAX_FILES) return;
  let entries: {
    name: string;
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
  }[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES) return;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      await walk(root, join(dir, entry.name), depth + 1, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const full = join(dir, entry.name);
    try {
      const info = await stat(full);
      if (!info.isFile() || info.size === 0) continue;
      const textLike = info.size <= MAX_BYTES;
      if (!textLike && info.size > MAX_BINARY_BYTES) continue;
      const buffer = await readFile(full);
      const rel = relative(root, full).split("\\").join("/");
      const isBinary = buffer.includes(0);
      if (isBinary) {
        const ext = entry.name.split(".").pop()?.toLowerCase() ?? "";
        out.push({
          path: rel,
          base64: buffer.toString("base64"),
          mime: BINARY_MIME[ext] ?? "application/octet-stream",
          bytes: buffer.length,
        });
        continue;
      }
      const content = buffer.toString("utf8");
      if (!content.trim()) continue;
      out.push({ path: rel, content, bytes: buffer.length });
    } catch {
      // 单个文件读不出来不该影响其它文件
    }
  }
}
