/**
 * 产物预览：把 docx / xlsx / pptx 变成可读文本。
 *
 * 目标不是「还原排版」，是让用户在手机上**点开就能看内容**，不用先保存再找系统应用。
 * 真要看排版，卡片上仍然有「保存 / 打开」。
 *
 * pdf：pdf-parse（v2 的 PDFParse）抽正文；扫描件抽不出字，如实说去用 OCR。
 */
import JSZip from "jszip";

export type PreviewResult =
  | { kind: "text"; text: string; truncated: boolean }
  | { kind: "none"; reason: string };

const MAX_CHARS = 20_000;

const clip = (text: string): { text: string; truncated: boolean } => {
  const clean = text.replace(/\n{3,}/g, "\n\n").trim();
  return clean.length > MAX_CHARS
    ? { text: `${clean.slice(0, MAX_CHARS)}\n\n…（预览截断）`, truncated: true }
    : { text: clean, truncated: false };
};

async function previewDocx(bytes: Buffer): Promise<string> {
  const mammoth = await import("mammoth");
  const result = await mammoth.extractRawText({ buffer: bytes });
  return result.value;
}

async function previewXlsx(bytes: Buffer): Promise<string> {
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes as unknown as ArrayBuffer);
  const lines: string[] = [];
  workbook.eachSheet((sheet) => {
    lines.push(`## ${sheet.name}`);
    let rows = 0;
    sheet.eachRow((row) => {
      if (rows >= 200) return;
      const cells = (row.values as unknown[])
        .slice(1)
        .map((value) => (value === null || value === undefined ? "" : String(value)))
        .join(" | ");
      lines.push(cells);
      rows += 1;
    });
    if (sheet.rowCount > 200) lines.push(`…（这张表还有 ${sheet.rowCount - 200} 行）`);
    lines.push("");
  });
  return lines.join("\n");
}

async function previewPdf(bytes: Buffer): Promise<string> {
  const { PDFParse } = await import("pdf-parse");
  const parser = new PDFParse({ data: new Uint8Array(bytes) });
  try {
    const result = await parser.getText();
    const text = String(result.text ?? "").replace(/\n-- \d+ of \d+ --/g, "");
    if (!text.trim()) throw new Error("这份 PDF 没有文字层（大概是扫描件），用 ocr_image 读");
    return text;
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}

async function previewPptx(bytes: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(bytes);
  const slides = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => {
      const number = (value: string) => Number(value.match(/slide(\d+)\.xml/)?.[1] ?? 0);
      return number(a) - number(b);
    });
  const lines: string[] = [];
  for (const [index, name] of slides.entries()) {
    const xml = await zip.files[name]!.async("string");
    // 每段文字在 <a:t> 里；按出现顺序拼起来就是这一页的读法
    const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((match) =>
      match[1]!
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&")
        .replace(/&#10;/g, "\n")
        .trim(),
    );
    const [title, ...rest] = texts.filter(Boolean);
    lines.push(`## 第 ${index + 1} 页${title ? `：${title}` : ""}`);
    for (const line of rest) lines.push(`- ${line}`);
    lines.push("");
  }
  return lines.join("\n");
}

export async function previewDocument(
  bytes: Buffer,
  mime: string,
  name = "",
): Promise<PreviewResult> {
  const lower = name.toLowerCase();
  try {
    if (mime.includes("wordprocessingml") || lower.endsWith(".docx"))
      return { kind: "text", ...clip(await previewDocx(bytes)) };
    if (mime.includes("spreadsheetml") || lower.endsWith(".xlsx"))
      return { kind: "text", ...clip(await previewXlsx(bytes)) };
    if (mime.includes("presentationml") || lower.endsWith(".pptx"))
      return { kind: "text", ...clip(await previewPptx(bytes)) };
    if (mime.startsWith("text/") || /\.(md|txt|csv|json|html)$/i.test(lower))
      return { kind: "text", ...clip(bytes.toString("utf8")) };
    if (mime === "application/pdf" || lower.endsWith(".pdf"))
      return { kind: "text", ...clip(await previewPdf(bytes)) };
    return { kind: "none", reason: "这种格式暂时只能保存到本地看" };
  } catch (error) {
    return {
      kind: "none",
      reason: `预览失败：${error instanceof Error ? error.message.slice(0, 120) : "未知错误"}`,
    };
  }
}
