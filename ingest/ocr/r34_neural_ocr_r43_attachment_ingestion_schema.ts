import { z } from "zod";

export const OCR_MIME_TYPES = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
] as const;

export const OCR_ENGINE_TIERS = [
  "tesseract-fast",
  "surya-layout",
  "paddle-ocr",
  "minicpm-v-fallback",
] as const;

export const OcrJobCreateSchema = z.object({
  fileName: z.string().min(1).max(255),
  mimeType: z.enum(OCR_MIME_TYPES),
  maxPageCount: z.number().int().min(1).max(500).default(50),
  minConfidenceBps: z.number().int().min(5000).max(9999).default(8500),
  extractTables: z.boolean().default(true),
});

export const OcrJobPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.string().min(1).max(64).optional(),
  minConfidenceBps: z.number().int().min(5000).max(9999).optional(),
});

export const OcrRawLineSchema = z.object({
  text: z.string(),
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  confidenceBps: z.number().int().min(0).max(10000),
});

export const IngestPageSchema = z.object({
  jobId: z.string().min(1).max(128),
  pageNum: z.number().int().min(1),
  rawLines: z.array(OcrRawLineSchema).min(1),
  tableRows: z.array(z.array(z.string())).optional(),
});

export type OcrMimeType = (typeof OCR_MIME_TYPES)[number];
export type OcrEngineTier = (typeof OCR_ENGINE_TIERS)[number];
export type OcrJobCreateInput = z.input<typeof OcrJobCreateSchema>;
export type OcrJobCreateParsed = z.output<typeof OcrJobCreateSchema>;
export type OcrJobPatchInput = z.input<typeof OcrJobPatchSchema>;
export type OcrJobPatchParsed = z.output<typeof OcrJobPatchSchema>;
export type OcrRawLine = z.output<typeof OcrRawLineSchema>;
export type IngestPageInput = z.input<typeof IngestPageSchema>;
export type IngestPageParsed = z.output<typeof IngestPageSchema>;
