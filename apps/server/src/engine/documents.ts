/**
 * 成品文档生成：docx / xlsx / pptx。
 *
 * 照 OPC 的 office skill-packs：用户要的是**能直接打开的文件**，不是一段 Markdown。
 * 它们用 Python 脚本（python-docx / openpyxl / python-pptx）；我们的电脑容器里
 * 没有这些库、也没有 pip，所以在服务端用纯 JS 生成（docx / exceljs / pptxgenjs），
 * 再把字节交给 artifact —— 客户端已有的卡片能直接「保存 / 打开」。
 */
import type { AgentArtifact } from "../../../../packages/domain/src/agent.ts";

export type DocumentFormat = "docx" | "xlsx" | "pptx";

export interface DocumentSection {
  heading?: string;
  paragraphs?: string[];
  bullets?: string[];
}

export interface DocumentSheet {
  name: string;
  rows: (string | number)[][];
}

export interface DocumentSlide {
  title: string;
  bullets?: string[];
  notes?: string;
}

export interface DocumentSpec {
  format: DocumentFormat;
  title: string;
  sections?: DocumentSection[];
  sheets?: DocumentSheet[];
  slides?: DocumentSlide[];
}

export interface BuiltDocument {
  bytes: Buffer;
  mime: string;
  ext: DocumentFormat;
}

const MIME: Record<DocumentFormat, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

async function buildDocx(spec: DocumentSpec): Promise<Buffer> {
  const { Document, HeadingLevel, Packer, Paragraph, TextRun } = await import("docx");
  const children = [
    new Paragraph({ text: spec.title, heading: HeadingLevel.TITLE }),
    ...(spec.sections ?? []).flatMap((section) => [
      ...(section.heading
        ? [new Paragraph({ text: section.heading, heading: HeadingLevel.HEADING_1 })]
        : []),
      ...(section.paragraphs ?? []).map((text) => new Paragraph({ children: [new TextRun(text)] })),
      ...(section.bullets ?? []).map((text) => new Paragraph({ text, bullet: { level: 0 } })),
    ]),
  ];
  const document = new Document({ sections: [{ children }] });
  return Packer.toBuffer(document);
}

async function buildXlsx(spec: DocumentSpec): Promise<Buffer> {
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "OpenMuse";
  const sheets = spec.sheets?.length ? spec.sheets : [{ name: "Sheet1", rows: [] }];
  for (const sheet of sheets) {
    const worksheet = workbook.addWorksheet(sheet.name.slice(0, 31) || "Sheet1");
    for (const row of sheet.rows) worksheet.addRow(row);
    // 第一行按表头处理：加粗 + 冻结
    if (sheet.rows.length > 0) {
      worksheet.getRow(1).font = { bold: true };
      worksheet.views = [{ state: "frozen", ySplit: 1 }];
    }
    worksheet.columns.forEach((column) => {
      let width = 10;
      column.eachCell?.({ includeEmpty: false }, (cell) => {
        width = Math.max(width, String(cell.value ?? "").length + 2);
      });
      column.width = Math.min(width, 60);
    });
  }
  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

async function buildPptx(spec: DocumentSpec): Promise<Buffer> {
  const module = await import("pptxgenjs");
  // pptxgenjs 是 CJS：默认导出藏在 default 上，类型声明没写构造签名
  const PptxGenJS = ((module as { default?: unknown }).default ??
    module) as unknown as new () => import("pptxgenjs").default;
  const deck = new PptxGenJS();
  deck.layout = "LAYOUT_16x9";
  deck.title = spec.title;

  const cover = deck.addSlide();
  cover.addText(spec.title, { x: 0.6, y: 2.1, w: 8.8, h: 1.4, fontSize: 32, bold: true });
  cover.addText(new Date().toISOString().slice(0, 10), {
    x: 0.6,
    y: 3.6,
    w: 8.8,
    h: 0.4,
    fontSize: 12,
    color: "888888",
  });

  for (const slide of spec.slides ?? []) {
    const page = deck.addSlide();
    page.addText(slide.title, { x: 0.5, y: 0.4, w: 9, h: 0.9, fontSize: 24, bold: true });
    if (slide.bullets?.length)
      page.addText(
        slide.bullets.map((text) => ({ text, options: { bullet: true } })),
        { x: 0.7, y: 1.5, w: 8.6, h: 3.2, fontSize: 16 },
      );
    if (slide.notes) page.addNotes(slide.notes);
  }

  const data = await deck.write({ outputType: "nodebuffer" });
  return Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
}

export async function buildDocument(spec: DocumentSpec): Promise<BuiltDocument> {
  const bytes =
    spec.format === "docx"
      ? await buildDocx(spec)
      : spec.format === "xlsx"
        ? await buildXlsx(spec)
        : await buildPptx(spec);
  if (bytes.byteLength < 200)
    throw new Error(`生成的 ${spec.format} 体积异常（${bytes.byteLength} 字节）`);
  return { bytes, mime: MIME[spec.format], ext: spec.format };
}

/** 文件名：去掉路径分隔符与控制字符，限长。 */
export function safeFileName(title: string, ext: string): string {
  const base = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return `${base || "document"}.${ext}`;
}

/** artifact data 的统一形状（客户端 FileArtifact 认这几个字段）。 */
export function artifactData(
  fileName: string,
  built: BuiltDocument,
): Pick<AgentArtifact, "data">["data"] {
  return {
    path: `/workspace/${fileName}`,
    mime: built.mime,
    size: built.bytes.byteLength,
    base64: built.bytes.toString("base64"),
  };
}
