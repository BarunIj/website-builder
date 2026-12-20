import { z } from "zod";

export const DEFAULT_CANDIDATE_MODELS = [
  "r38-fast-draft-a",
  "r38-fast-draft-b",
  "r38-fast-draft-c",
] as const;

export const LOCAL_IFRAME_CSP_HEADER =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'";

export const LAYOUT_ARCHETYPES = [
  "bento-grid",
  "editorial-split",
  "minimal-card",
] as const;

export type LayoutArchetype = (typeof LAYOUT_ARCHETYPES)[number];

export const RacerStatusSchema = z.enum(["active", "paused", "archived"]);
export type RacerStatus = z.infer<typeof RacerStatusSchema>;

export const CreateRacerSchema = z.object({
  name: z.string().min(1).max(120),
  candidateModels: z
    .array(z.string().min(1).max(120))
    .min(2)
    .max(5)
    .default([...DEFAULT_CANDIDATE_MODELS]),
  smallModelDraftMode: z.boolean().default(true),
  r16FlagKey: z.string().min(1).max(120).default("ui_speculative_race_v1"),
  iframeSandboxPolicy: z.string().min(1).max(200).default("allow-scripts"),
});

export type CreateRacerInput = z.infer<typeof CreateRacerSchema>;

export const UpdateRacerSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  status: RacerStatusSchema.optional(),
  smallModelDraftMode: z.boolean().optional(),
  candidateModels: z.array(z.string().min(1).max(120)).min(2).max(5).optional(),
  expectedVersion: z.number().int().min(1),
});

export type UpdateRacerInput = z.infer<typeof UpdateRacerSchema>;

export const RunVariantRaceSchema = z.object({
  racerId: z.string().min(1).max(120),
  prompt: z.string().min(1).max(4000),
  designTokens: z.record(z.string(), z.string()).optional(),
  maxVariants: z.number().int().min(2).max(5).default(3),
  useSmallModelDraft: z.boolean().optional(),
});

export type RunVariantRaceInput = z.infer<typeof RunVariantRaceSchema>;

export interface RacerPayload {
  name: string;
  candidateModels: string[];
  smallModelDraftMode: boolean;
  r16FlagKey: string;
  iframeSandboxPolicy: string;
  status: RacerStatus;
}
