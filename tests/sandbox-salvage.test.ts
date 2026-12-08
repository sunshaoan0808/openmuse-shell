import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectSalvageable } from "../apps/server/src/engine/sandbox-salvage.ts";

// 2026-12-08 实测：任务写 notes/task-check.md 报成功，沙箱一销毁文件就没了。
// 收尾前把工作区里的文本文件捡出来 → 变成 artifact。
test("捡文本文件，跳过二进制与依赖目录", async () => {
  const dir = await mkdtemp(join(tmpdir(), "salvage-"));
  try {
    await mkdir(join(dir, "notes"), { recursive: true });
    await mkdir(join(dir, "node_modules", "x"), { recursive: true });
    await writeFile(join(dir, "notes", "task-check.md"), "# 检查\n内容\n", "utf8");
    await writeFile(join(dir, "node_modules", "x", "index.js"), "module.exports = 1;\n", "utf8");
    await writeFile(join(dir, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    await writeFile(join(dir, "empty.txt"), "", "utf8");

    const files = await collectSalvageable(dir);
    assert.deepEqual(
      files.map((f) => f.path),
      ["notes/task-check.md"],
    );
    assert.match(files[0].content, /# 检查/);
    assert.equal(files[0].bytes, Buffer.byteLength("# 检查\n内容\n"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
