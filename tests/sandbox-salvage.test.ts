import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectSalvageable } from "../apps/server/src/engine/sandbox-salvage.ts";

// 2026-12-08 实测：任务写 notes/task-check.md 报成功，沙箱一销毁文件就没了。
// 收尾前把工作区里的文件捡出来 → 变成 artifact：文本给正文，二进制给 base64。
test("文本给正文、二进制给 base64，跳过依赖目录与空文件", async () => {
  const dir = await mkdtemp(join(tmpdir(), "salvage-"));
  try {
    await mkdir(join(dir, "notes"), { recursive: true });
    await mkdir(join(dir, "node_modules", "x"), { recursive: true });
    await writeFile(join(dir, "notes", "task-check.md"), "# 检查\n内容\n", "utf8");
    await writeFile(join(dir, "node_modules", "x", "index.js"), "module.exports = 1;\n", "utf8");
    // 一个假的 pptx：zip 头 + NUL → 走二进制分支
    await writeFile(join(dir, "slides.pptx"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]));
    await writeFile(join(dir, "empty.txt"), "", "utf8");

    const files = await collectSalvageable(dir);
    const byPath = new Map(files.map((f) => [f.path, f]));
    assert.deepEqual([...byPath.keys()].sort(), ["notes/task-check.md", "slides.pptx"]);

    const text = byPath.get("notes/task-check.md");
    assert.match(text?.content ?? "", /# 检查/);
    assert.equal(text?.bytes, Buffer.byteLength("# 检查\n内容\n"));

    const binary = byPath.get("slides.pptx");
    assert.ok(binary?.base64 && binary.base64.length > 0, "二进制要留 base64");
    assert.equal(
      binary?.mime,
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
