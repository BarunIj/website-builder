import { z } from "zod";

export const R38TargetModelSchema = z.enum([
  "claude-sonnet-4",
  "gpt-5-codex",
  "gemini-2.5-pro",
  "gemini-2.5-flash",
  "qwen3-coder-32b",
]);

export const R38RouterStatusSchema = z.enum([
  "queued",
  "routed",
  "applied",
  "degraded_fallback",
]);

export const R38FileDiffInputSchema = z.object({
  path: z.string().min(1),
  originalContent: z.string(),
  patchedContent: z.string(),
});

export const R38RouterCreateSchema = z.object({
  prompt: z.string().min(1).max(16000),
  targetModel: R38TargetModelSchema,
  files: z.array(R38FileDiffInputSchema).min(1).max(50),
  maxConcurrency: z.number().int().min(1).max(16).default(4),
  simulateDegraded: z.boolean().optional(),
});

export const R38RouterPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: R38RouterStatusSchema.optional(),
  targetModel: R38TargetModelSchema.optional(),
  notes: z.string().max(1000).optional(),
});

export type R38TargetModel = z.infer<typeof R38TargetModelSchema>;
export type R38RouterStatus = z.infer<typeof R38RouterStatusSchema>;
export type R38FileDiffInput = z.infer<typeof R38FileDiffInputSchema>;
export type R38RouterCreateInput = z.input<typeof R38RouterCreateSchema>;
export type R38RouterCreateParsed = z.output<typeof R38RouterCreateSchema>;
export type R38RouterPatchInput = z.infer<typeof R38RouterPatchSchema>;
