import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDocument, safeFileName } from "../apps/server/src/engine/documents.ts";

const MAGIC: Record<string, string> = { docx: "PK", xlsx: "PK", pptx: "PK" };

test("docx / xlsx / pptx 都能生成，且是合法 zip 头", async () => {
  const cases = [
    {
      format: "docx" as const,
      title: "验收报告",
      sections: [
        { heading: "结论", paragraphs: ["一切正常"] },
        { heading: "细节", bullets: ["A", "B"] },
      ],
    },
    {
      format: "xlsx" as const,
      title: "明细",
      sheets: [
        {
          name: "明细",
          rows: [
            ["项目", "金额"],
            ["房租", 3200],
            ["水电", 180],
          ],
        },
      ],
    },
    {
      format: "pptx" as const,
      title: "周报",
      slides: [{ title: "本周", bullets: ["完成 A", "推进 B"], notes: "口头补充" }],
    },
  ];
  for (const spec of cases) {
    const built = await buildDocument(spec);
    assert.ok(built.bytes.byteLength > 1000, `${spec.format} 太小`);
    assert.equal(
      built.bytes.subarray(0, 2).toString(),
      MAGIC[spec.format],
      `${spec.format} 不是 zip`,
    );
    assert.ok(built.mime.includes("openxmlformats"), `${spec.format} mime 不对`);
  }
});

test("文件名去掉路径分隔符与非法字符", () => {
  assert.equal(safeFileName("报告/草稿:v2", "docx"), "报告-草稿-v2.docx");
  assert.equal(safeFileName("   ", "xlsx"), "document.xlsx");
  assert.ok(safeFileName("长".repeat(200), "pptx").length <= 68);
});
