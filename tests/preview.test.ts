import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDocument } from "../apps/server/src/engine/documents.ts";
import { previewDocument } from "../apps/server/src/engine/preview.ts";

test("docx 预览能读出正文与标题", async () => {
  const built = await buildDocument({
    format: "docx",
    title: "验收报告",
    sections: [{ heading: "结论", paragraphs: ["一切正常"] }],
  });
  const preview = await previewDocument(built.bytes, built.mime, "验收报告.docx");
  assert.equal(preview.kind, "text");
  if (preview.kind !== "text") return;
  assert.match(preview.text, /验收报告/);
  assert.match(preview.text, /一切正常/);
});

test("xlsx 预览按表输出，表头也在", async () => {
  const built = await buildDocument({
    format: "xlsx",
    title: "开销",
    sheets: [
      {
        name: "明细",
        rows: [
          ["项目", "金额"],
          ["房租", 3200],
        ],
      },
    ],
  });
  const preview = await previewDocument(built.bytes, built.mime, "开销.xlsx");
  assert.equal(preview.kind, "text");
  if (preview.kind !== "text") return;
  assert.match(preview.text, /## 明细/);
  assert.match(preview.text, /房租 \| 3200/);
});

test("pptx 预览按页输出要点", async () => {
  const built = await buildDocument({
    format: "pptx",
    title: "周报",
    slides: [{ title: "本周进展", bullets: ["完成 A", "推进 B"] }],
  });
  const preview = await previewDocument(built.bytes, built.mime, "周报.pptx");
  assert.equal(preview.kind, "text");
  if (preview.kind !== "text") return;
  assert.match(preview.text, /第 2 页/);
  assert.match(preview.text, /完成 A/);
});

test("pdf 与陌生格式如实说看不了", async () => {
  const pdf = await previewDocument(Buffer.from("%PDF-1.4"), "application/pdf", "a.pdf");
  assert.equal(pdf.kind, "none");
  const bin = await previewDocument(Buffer.from([0, 1, 2, 3]), "application/octet-stream", "a.bin");
  assert.equal(bin.kind, "none");
});

test("坏文件不抛，返回看不了的原因", async () => {
  const broken = await previewDocument(
    Buffer.from("PK not really"),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "x.docx",
  );
  assert.equal(broken.kind, "none");
  if (broken.kind !== "none") return;
  assert.match(broken.reason, /预览失败/);
});
