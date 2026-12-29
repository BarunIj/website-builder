import { z } from "zod";

export const F19_FEATURE_ID = "R36-F19" as const;
export const F19_CONTRACT = "internal.core.v1" as const;
export const F19_CLOUD_EVENT_TYPE =
  "com.atelier.r36.zero_friction_importer_interactive_templates.v1" as const;

export const OnboardingStageSchema = z.enum([
  "welcome",
  "imported",
  "configured",
  "launched",
  "degraded_fallback",
]);
export type OnboardingStage = z.infer<typeof OnboardingStageSchema>;

export const ImportSourceTypeSchema = z.enum([
  "github_repo",
  "figma_json",
  "html_bundle",
  "starter_template",
]);
export type ImportSourceType = z.infer<typeof ImportSourceTypeSchema>;

export const OnboardingCreateSchema = z.object({
  projectName: z.string().min(2).max(120),
  sourceType: ImportSourceTypeSchema,
  templateId: z.string().min(2).max(64).default("saas-landing-v1"),
  rawManifest: z.string().min(2).max(65536),
  brandTokens: z.record(z.string(), z.string()).default({}),
  targetStage: OnboardingStageSchema.default("imported"),
  simulateDegraded: z.boolean().optional(),
});
export type OnboardingCreateInput = z.infer<typeof OnboardingCreateSchema>;

export const OnboardingPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  nextStage: OnboardingStageSchema.optional(),
  brandTokens: z.record(z.string(), z.string()).optional(),
});
export type OnboardingPatchInput = z.infer<typeof OnboardingPatchSchema>;

export const ImportPreviewInputSchema = z.object({
  sourceType: ImportSourceTypeSchema,
  templateId: z.string().min(2).max(64).default("saas-landing-v1"),
  rawManifest: z.string().min(2).max(65536),
  brandTokens: z.record(z.string(), z.string()).default({}),
});
export type ImportPreviewInput = z.infer<typeof ImportPreviewInputSchema>;

export interface StarterTemplateSpec {
  id: string;
  name: string;
  category: string;
  defaultRoutes: string[];
  defaultComponents: string[];
  baseLcpBudgetMs: number;
  defaultBrandTokens: Record<string, string>;
}

export interface HydratedImportPreview {
  sourceType: ImportSourceType;
  templateId: string;
  templateName: string;
  detectedPages: string[];
  detectedRoutes: string[];
  detectedComponents: string[];
  sanitizedHtmlSnippet: string;
  removedXssCount: number;
  removedXssVectors: string[];
  brandTokens: Record<string, string>;
  estimatedLcpMs: number;
  lcpBudgetMs: number;
  lcpSlaPassed: boolean;
  blueprintDigestSha256: string;
}

export interface OnboardingPayload {
  featureId: typeof F19_FEATURE_ID;
  contract: typeof F19_CONTRACT;
  projectName: string;
  stage: OnboardingStage;
  sourceType: ImportSourceType;
  templateId: string;
  preview: HydratedImportPreview;
  degraded: boolean;
  degradedReason?: string;
  updatedAt: string;
  updatedBy: string;
}
