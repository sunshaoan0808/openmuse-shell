import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * PDF 逐页渲染成 PNG。
 *
 * 文本预览（preview.ts）能读字，但表格、图表、版式全丢了；真要看「长什么样」，
 * 得把页面画出来。宿主机装了 poppler-utils（pdftoppm），容器里也有，但渲染放在
 * 服务端：产物字节本来就在服务端，不用为看一眼去起容器。
 *
 * 缓存：按「产物 id + 页码 + 宽度」哈希落盘，同一页只渲染一次。
 */
export interface RenderedPage {
  bytes: Buffer;
  page: number;
  pages: number;
}

const CACHE_DIR = join(tmpdir(), "openmuse-pdf-pages");

export async function pdfPageCount(bytes: Buffer): Promise<number> {
  // pdfinfo 读页数；没有就退回用 pdftoppm 渲染到最后一页（贵），所以优先 pdfinfo
  const file = join(CACHE_DIR, `probe-${createHash("sha1").update(bytes).digest("hex")}.pdf`);
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(file, bytes);
  try {
    const { stdout } = await run("pdfinfo", [file], { timeout: 15_000 });
    const match = /Pages:\s+(\d+)/.exec(stdout);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

export async function renderPdfPage(
  bytes: Buffer,
  page: number,
  width = 1100,
): Promise<RenderedPage> {
  const key = createHash("sha1").update(bytes).digest("hex");
  const target = join(CACHE_DIR, `${key}-p${page}-w${width}.png`);
  const total = await pdfPageCount(bytes);
  const safePage = Math.max(1, total ? Math.min(page, total) : page);

  try {
    const info = await stat(target);
    if (info.size > 0) return { bytes: await readFile(target), page: safePage, pages: total };
  } catch {
    // 没缓存，渲染
  }

  await mkdir(CACHE_DIR, { recursive: true });
  const source = join(CACHE_DIR, `${key}.pdf`);
  try {
    await stat(source);
  } catch {
    await writeFile(source, bytes);
  }

  // -singlefile：只输出一个文件，文件名就是我们给的 target（不加页码后缀）
  const prefix = target.replace(/\.png$/, "");
  await run(
    "pdftoppm",
    [
      "-png",
      "-singlefile",
      "-f",
      String(safePage),
      "-l",
      String(safePage),
      "-scale-to-x",
      String(width),
      "-scale-to-y",
      "-1",
      source,
      prefix,
    ],
    { timeout: 60_000 },
  );
  return { bytes: await readFile(target), page: safePage, pages: total };
}
