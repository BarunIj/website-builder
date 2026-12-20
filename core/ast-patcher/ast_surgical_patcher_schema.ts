import { z } from "zod";

export const F45_FEATURE_ID = "R36-F45" as const;
export const F45_ROUTE =
  "/api/v2/website_builder/tree-sitter-surgical-ast-search-and-replace-patcher" as const;
export const F45_ALIAS = "/f45-ast-surgical-patcher" as const;

export const SUPPORTED_LANGUAGES = [
  "typescript",
  "javascript",
  "tsx",
  "jsx",
  "css",
  "html",
  "json",
  "python",
  "go",
  "rust",
] as const;

export const MATCH_TIERS = [
  "exact",
  "whitespace-normalized",
  "anchor-window",
  "no-match",
] as const;

export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];
export type MatchTier = (typeof MATCH_TIERS)[number];

export const PatcherCreateSchema = z.object({
  name: z.string().trim().min(1, "name is required").max(160),
  language: z.string().trim().min(1, "language is required").max(64),
  fuzzyMatchEnabled: z.boolean().default(true),
  description: z.string().trim().max(1000).optional(),
  anchorSimilarityThreshold: z.number().min(0.1).max(1.0).default(0.6),
});

export const PatcherPatchSchema = z.object({
  expectedVersion: z
    .number()
    .int()
    .positive("expectedVersion must be a positive integer"),
  name: z.string().trim().min(1).max(160).optional(),
  language: z.string().trim().min(1).max(64).optional(),
  fuzzyMatchEnabled: z.boolean().optional(),
  description: z.string().trim().max(1000).optional(),
  anchorSimilarityThreshold: z.number().min(0.1).max(1.0).optional(),
  status: z.enum(["active", "paused", "archived"]).optional(),
});

export const ApplyPatchSchema = z.object({
  patcherId: z.string().trim().min(1, "patcherId is required"),
  filePath: z.string().trim().min(1, "filePath is required").max(512),
  originalSource: z.string(),
  searchBlock: z.string().min(1, "searchBlock is required"),
  replaceBlock: z.string(),
});

export type PatcherCreateInput = z.infer<typeof PatcherCreateSchema>;
export type PatcherPatchInput = z.infer<typeof PatcherPatchSchema>;
export type ApplyPatchInput = z.infer<typeof ApplyPatchSchema>;
