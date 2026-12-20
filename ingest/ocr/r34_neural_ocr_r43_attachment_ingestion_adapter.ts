import { sha256Checksum } from "../../src/server/prod/runtime_primitives";
import type {
  OcrEngineTier,
  OcrRawLine,
} from "./r34_neural_ocr_r43_attachment_ingestion_schema";

export interface NormalizedOcrBox {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  confidenceBps: number;
}

export interface NormalizedOcrPage {
  pageNum: number;
  engineUsed: OcrEngineTier;
  confidenceBps: number;
  markdownText: string;
  boxes: NormalizedOcrBox[];
  pageSha256: string;
}

function clampCoord(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1000, Math.max(0, Math.round(value)));
}

function escapeMarkdownCell(cell: string): string {
  return cell.replaceAll("|", "\\|").replaceAll("\n", " ").trim();
}

export function routeOcrEngineByConfidence(
  avgConfidenceBps: number,
  minConfidenceBps: number,
): OcrEngineTier {
  if (avgConfidenceBps >= minConfidenceBps) {
    return "tesseract-fast";
  }
  if (avgConfidenceBps >= 7000) {
    return "surya-layout";
  }
  if (avgConfidenceBps >= 5000) {
    return "paddle-ocr";
  }
  return "minicpm-v-fallback";
}

function formatMarkdownTable(
  tableRows: readonly (readonly string[])[],
): string {
  if (tableRows.length === 0) return "";
  const header = tableRows[0] ?? [];
  const colCount = Math.max(
    header.length,
    ...tableRows.map((row) => row.length),
  );
  if (colCount === 0) return "";

  const padRow = (row: readonly string[]): string[] => {
    const cells: string[] = [];
    for (let i = 0; i < colCount; i += 1) {
      cells.push(escapeMarkdownCell(row[i] ?? ""));
    }
    return cells;
  };

  const headerLine = `| ${padRow(header).join(" | ")} |`;
  const separatorLine = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
  const bodyLines = tableRows
    .slice(1)
    .map((row) => `| ${padRow(row).join(" | ")} |`);

  return [headerLine, separatorLine, ...bodyLines].join("\n");
}

export function normalizeOcrPage(params: {
  pageNum: number;
  rawLines: readonly OcrRawLine[];
  tableRows?: readonly (readonly string[])[];
  minConfidenceBps: number;
}): NormalizedOcrPage {
  const maxX = Math.max(
    1,
    ...params.rawLines.map((line) => line.x + line.width),
  );
  const maxY = Math.max(
    1,
    ...params.rawLines.map((line) => line.y + line.height),
  );

  const boxes: NormalizedOcrBox[] = params.rawLines.map((line) => {
    const x = clampCoord((line.x / maxX) * 1000);
    const y = clampCoord((line.y / maxY) * 1000);
    const rawWidth = clampCoord((line.width / maxX) * 1000);
    const rawHeight = clampCoord((line.height / maxY) * 1000);
    return {
      text: line.text,
      x,
      y,
      width: Math.min(rawWidth, 1000 - x),
      height: Math.min(rawHeight, 1000 - y),
      confidenceBps: Math.min(
        10000,
        Math.max(0, Math.round(line.confidenceBps)),
      ),
    };
  });

  const confidenceSum = boxes.reduce((acc, box) => acc + box.confidenceBps, 0);
  const confidenceBps =
    boxes.length > 0 ? Math.round(confidenceSum / boxes.length) : 0;

  const engineUsed = routeOcrEngineByConfidence(
    confidenceBps,
    params.minConfidenceBps,
  );

  const textBlock = params.rawLines
    .map((line) => line.text.trim())
    .filter((line) => line.length > 0)
    .join("\n");

  const tableBlock =
    params.tableRows && params.tableRows.length > 0
      ? formatMarkdownTable(params.tableRows)
      : "";

  const markdownText =
    textBlock && tableBlock
      ? `${textBlock}\n\n${tableBlock}`
      : textBlock || tableBlock;

  const pageSha256 = sha256Checksum({
    pageNum: params.pageNum,
    engineUsed,
    confidenceBps,
    markdownText,
    boxes,
  });

  return {
    pageNum: params.pageNum,
    engineUsed,
    confidenceBps,
    markdownText,
    boxes,
    pageSha256,
  };
}
