import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { pdfPageCount, renderPdfPage } from "../apps/server/src/engine/pdf-pages.ts";

async function samplePdf(pages: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let index = 1; index <= pages; index += 1) {
    const page = doc.addPage([420, 300]);
    page.drawText(`Page ${index} of test`, { x: 40, y: 200, size: 18, font });
  }
  return Buffer.from(await doc.save());
}

test("pdfinfo 能数出页数", async () => {
  const count = await pdfPageCount(await samplePdf(3));
  assert.equal(count, 3);
});

test("逐页渲染出 PNG，越界页码被夹到最后一页", async () => {
  const pdf = await samplePdf(2);
  const first = await renderPdfPage(pdf, 1, 600);
  assert.equal(first.page, 1);
  assert.equal(first.bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.ok(first.bytes.byteLength > 1000);

  const beyond = await renderPdfPage(pdf, 99, 600);
  assert.equal(beyond.page, 2);
  assert.equal(beyond.pages, 2);
});

test("同一页第二次走缓存，字节完全一样", async () => {
  const pdf = await samplePdf(1);
  const a = await renderPdfPage(pdf, 1, 500);
  const b = await renderPdfPage(pdf, 1, 500);
  assert.equal(a.bytes.equals(b.bytes), true);
});
