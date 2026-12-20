import crypto from "node:crypto";
import type { PdfExportJobCreateInput } from "./r01_deterministic_pdf_branded_report_export_schema";

export type PdfDocumentInput = Pick<
  PdfExportJobCreateInput,
  "title" | "brandName" | "primaryColorHex" | "watermark" | "sections"
> & {
  deterministic?: boolean;
};

export interface RenderedPdfResult {
  pdfBuffer: Buffer;
  pdfBase64: string;
  pdfSha256: string;
  pageCount: number;
  byteSize: number;
  htmlPreview: string;
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapePdfText(text: string): string {
  return text
    .replaceAll("\r\n", " ")
    .replaceAll("\n", " ")
    .replaceAll("\r", " ")
    .replace(/[^\x20-\x7e]/g, "?")
    .replaceAll("\\", "\\\\")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)");
}

function hexToRgbUnit(hex: string): [string, string, string] {
  const safeHex = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : "#0f172a";
  const r = Number.parseInt(safeHex.slice(1, 3), 16) / 255;
  const g = Number.parseInt(safeHex.slice(3, 5), 16) / 255;
  const b = Number.parseInt(safeHex.slice(5, 7), 16) / 255;
  return [r.toFixed(3), g.toFixed(3), b.toFixed(3)];
}

function wrapText(text: string, maxChars: number): string[] {
  const paragraphs = text.replaceAll("\r\n", "\n").split("\n");
  const lines: string[] = [];

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      lines.push("");
      continue;
    }
    const words = trimmed.split(/\s+/);
    let current = "";
    for (const word of words) {
      if (!current) {
        current = word;
      } else if (current.length + 1 + word.length <= maxChars) {
        current = `${current} ${word}`;
      } else {
        lines.push(current);
        current = word;
      }
    }
    if (current) {
      lines.push(current);
    }
  }

  return lines.length > 0 ? lines : [""];
}

export function serializeBrandedHtml(doc: PdfDocumentInput): string {
  const safeTitle = escapeHtml(doc.title);
  const safeBrand = escapeHtml(doc.brandName);
  const safeColor = /^#[0-9a-fA-F]{6}$/.test(doc.primaryColorHex)
    ? doc.primaryColorHex
    : "#0f172a";
  const watermarkHtml = doc.watermark
    ? `<div class="watermark" data-watermark="${escapeHtml(doc.watermark)}">${escapeHtml(doc.watermark)}</div>`
    : "";

  const sectionsHtml = doc.sections
    .map(
      (section) =>
        `<section class="report-section"><h2>${escapeHtml(section.heading)}</h2><p>${escapeHtml(section.body)}</p></section>`,
    )
    .join("\n");

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<title>${safeTitle}</title>`,
    `<style>:root{--brand-primary:${safeColor};}body{font-family:Helvetica,Arial,sans-serif;color:#0f172a;margin:32px;}header{border-bottom:3px solid var(--brand-primary);padding-bottom:12px;margin-bottom:24px;}h1{color:var(--brand-primary);margin:4px 0 0;}h2{color:var(--brand-primary);}.brand{font-size:12px;text-transform:uppercase;letter-spacing:0.08em;}.watermark{opacity:0.15;font-weight:bold;letter-spacing:0.2em;}</style>`,
    "</head>",
    "<body>",
    watermarkHtml,
    `<header><div class="brand">${safeBrand}</div><h1>${safeTitle}</h1></header>`,
    "<main>",
    sectionsHtml,
    "</main>",
    "</body>",
    "</html>",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

interface TextLineOp {
  text: string;
  size: number;
  x: number;
  y: number;
  color: [string, string, string];
}

function paginateDocument(doc: PdfDocumentInput): TextLineOp[][] {
  const brandRgb = hexToRgbUnit(doc.primaryColorHex);
  const bodyRgb: [string, string, string] = ["0.059", "0.090", "0.165"];
  const mutedRgb: [string, string, string] = ["0.392", "0.455", "0.545"];

  const pages: TextLineOp[][] = [];
  let ops: TextLineOp[] = [];
  let cursorY = 740;
  const bottomMargin = 64;

  const startNewPage = () => {
    if (ops.length > 0) {
      pages.push(ops);
    }
    ops = [];
    cursorY = 740;
  };

  ops.push({
    text: doc.brandName.toUpperCase(),
    size: 10,
    x: 50,
    y: cursorY,
    color: mutedRgb,
  });
  cursorY -= 24;

  for (const titleLine of wrapText(doc.title, 48)) {
    ops.push({
      text: titleLine,
      size: 18,
      x: 50,
      y: cursorY,
      color: brandRgb,
    });
    cursorY -= 24;
  }
  cursorY -= 12;

  for (const section of doc.sections) {
    if (cursorY < bottomMargin + 40) {
      startNewPage();
    }
    for (const headingLine of wrapText(section.heading, 64)) {
      ops.push({
        text: headingLine,
        size: 13,
        x: 50,
        y: cursorY,
        color: brandRgb,
      });
      cursorY -= 18;
    }
    for (const bodyLine of wrapText(section.body, 82)) {
      if (cursorY < bottomMargin) {
        startNewPage();
      }
      ops.push({
        text: bodyLine,
        size: 10,
        x: 50,
        y: cursorY,
        color: bodyRgb,
      });
      cursorY -= 14;
    }
    cursorY -= 10;
  }

  if (ops.length > 0) {
    pages.push(ops);
  }

  return pages.length > 0 ? pages : [[]];
}

function buildPageContentStream(
  ops: readonly TextLineOp[],
  doc: PdfDocumentInput,
  pageNumber: number,
  pageCount: number,
): string {
  const brandRgb = hexToRgbUnit(doc.primaryColorHex);
  const commands: string[] = [];

  commands.push(`${brandRgb[0]} ${brandRgb[1]} ${brandRgb[2]} RG`);
  commands.push("2 w");
  commands.push("50 760 m 562 760 l S");

  if (doc.watermark) {
    commands.push("0.820 0.840 0.870 rg");
    commands.push(
      `BT /F1 28 Tf 0.866 0.500 -0.500 0.866 150 320 Tm (${escapePdfText(doc.watermark)}) Tj ET`,
    );
  }

  for (const op of ops) {
    if (!op.text) continue;
    commands.push(`${op.color[0]} ${op.color[1]} ${op.color[2]} rg`);
    commands.push(
      `BT /F1 ${op.size} Tf 1 0 0 1 ${op.x} ${op.y} Tm (${escapePdfText(op.text)}) Tj ET`,
    );
  }

  commands.push("0.450 0.480 0.530 rg");
  commands.push(
    `BT /F1 8 Tf 1 0 0 1 50 32 Tm (${escapePdfText(`${doc.brandName} | Page ${pageNumber} of ${pageCount}`)}) Tj ET`,
  );

  return `${commands.join("\n")}\n`;
}

export function renderDeterministicPdfBytes(
  doc: PdfDocumentInput,
): RenderedPdfResult {
  const htmlPreview = serializeBrandedHtml(doc);
  const pagesOps = paginateDocument(doc);
  const pageCount = pagesOps.length;

  const objects: string[] = [];
  const pageObjectIds: number[] = [];

  // Placeholder slots for Catalog (1), Pages (2), Font (3)
  objects.push("");
  objects.push("");
  objects.push(
    "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  );

  let nextId = 4;
  for (let i = 0; i < pageCount; i += 1) {
    const contentId = nextId;
    const pageId = nextId + 1;
    nextId += 2;
    pageObjectIds.push(pageId);

    const streamBody = buildPageContentStream(
      pagesOps[i] ?? [],
      doc,
      i + 1,
      pageCount,
    );
    const streamLength = Buffer.byteLength(streamBody, "utf8");
    objects.push(
      `${contentId} 0 obj\n<< /Length ${streamLength} >>\nstream\n${streamBody}endstream\nendobj\n`,
    );
    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
    );
  }

  const kidsRef = pageObjectIds.map((id) => `${id} 0 R`).join(" ");
  objects[0] = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
  objects[1] = `2 0 obj\n<< /Type /Pages /Kids [${kidsRef}] /Count ${pageCount} >>\nendobj\n`;

  const header = "%PDF-1.4\n";
  const parts: string[] = [header];
  const offsets: number[] = [0];
  let byteOffset = Buffer.byteLength(header, "utf8");

  for (const obj of objects) {
    offsets.push(byteOffset);
    parts.push(obj);
    byteOffset += Buffer.byteLength(obj, "utf8");
  }

  const xrefOffset = byteOffset;
  const totalObjects = objects.length + 1;
  const xrefLines = [
    "xref",
    `0 ${totalObjects}`,
    "0000000000 65535 f ",
    ...offsets
      .slice(1)
      .map((offset) => `${String(offset).padStart(10, "0")} 00000 n `),
  ];

  const trailer = [
    ...xrefLines,
    "trailer",
    `<< /Size ${totalObjects} /Root 1 0 R >>`,
    "startxref",
    String(xrefOffset),
    "%%EOF",
    "",
  ].join("\n");

  parts.push(trailer);

  const pdfBuffer = Buffer.from(parts.join(""), "utf8");
  const pdfSha256 = crypto.createHash("sha256").update(pdfBuffer).digest("hex");

  return {
    pdfBuffer,
    pdfBase64: pdfBuffer.toString("base64"),
    pdfSha256,
    pageCount,
    byteSize: pdfBuffer.byteLength,
    htmlPreview,
  };
}
