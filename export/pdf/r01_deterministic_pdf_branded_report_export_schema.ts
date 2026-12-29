import { z } from "zod";

export const FEATURE_ID = "R36-F24";
export const OWNERSHIP_ID = "OWN-01";
export const CONTRACT_ID = "contracts.pdf.render.http.v1";
export const CLOUD_EVENT_TYPE =
  "com.atelier.r36.r01_deterministic_pdf_branded_report_export.v1";

export const PdfExportSectionSchema = z.object({
  heading: z.string().min(1),
  body: z.string().min(1),
});

export const PdfExportJobCreateSchema = z.object({
  title: z.string().min(1),
  brandName: z.string().min(1),
  primaryColorHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#0f172a"),
  watermark: z.string().min(1).optional(),
  deterministic: z.boolean().default(true),
  sections: z.array(PdfExportSectionSchema).min(1),
});

export const PdfExportJobPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  watermark: z.string().optional(),
});

export const RenderPdfSchema = z.object({
  jobId: z.string().min(1),
});

export type PdfExportSection = z.infer<typeof PdfExportSectionSchema>;
export type PdfExportJobCreateInput = z.infer<typeof PdfExportJobCreateSchema>;
export type PdfExportJobPatchInput = z.infer<typeof PdfExportJobPatchSchema>;
export type RenderPdfInput = z.infer<typeof RenderPdfSchema>;
