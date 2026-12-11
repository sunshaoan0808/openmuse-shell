import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyEvidence,
  missingFrom,
  pathsIn,
  presenceScript,
  reviewEvidence,
  withinWorkspace,
} from "../apps/server/src/engine/evidence.ts";

test("classifyEvidence 分清路径 / URL / 命令 / 纯文字", () => {
  assert.equal(classifyEvidence("文件已生成：/workspace/report.md"), "path");
  assert.equal(classifyEvidence("见 https://example.com/a"), "url");
  assert.equal(classifyEvidence("HTTP 200，112849 字节"), "command");
  assert.equal(classifyEvidence("已经全部做完了"), "text");
});

test("pathsIn 抽出路径并去掉反引号与标点", () => {
  assert.deepEqual(pathsIn("写出 `/workspace/out/a.md`，共 12KB"), ["/workspace/out/a.md"]);
  assert.deepEqual(pathsIn("相对路径 report.md 也认"), ["report.md"]);
  // 域名里的斜杠不算路径
  assert.deepEqual(pathsIn("https://example.com/a/b"), []);
});

test("reviewEvidence：没有产物路径就是未验证", () => {
  const review = reviewEvidence(["已经全部做完了", "HTTP 200"]);
  assert.equal(review.verified, false);
  assert.match(review.reason ?? "", /产物路径/);
});

test("reviewEvidence：有产物路径就进入核对", () => {
  const review = reviewEvidence(["/workspace/report.md", "共 12KB"]);
  assert.equal(review.verified, true);
  assert.deepEqual(review.paths, ["/workspace/report.md"]);
});

test("withinWorkspace 挡住越界路径", () => {
  assert.equal(withinWorkspace("/workspace/a.md"), true);
  assert.equal(withinWorkspace("a.md"), true);
  assert.equal(withinWorkspace("/etc/passwd"), false);
  assert.equal(withinWorkspace("/workspace/../etc/passwd"), false);
});

test("presenceScript / missingFrom 对得上", () => {
  const script = presenceScript(["/workspace/a.md", "/workspace/b c.md"]);
  assert.match(script, /-e "\/workspace\/a.md"/);
  assert.match(script, /"\/workspace\/b c.md"/);
  const stdout = "MISSING /workspace/b c.md\n别的输出\n";
  assert.deepEqual(missingFrom(stdout), ["/workspace/b c.md"]);
  assert.deepEqual(missingFrom(""), []);
});
