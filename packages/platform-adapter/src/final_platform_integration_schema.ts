import { z } from "zod";

export const F40_FEATURE_ID = "R36-F40" as const;
export const F40_CONTRACT = "contracts.platform.sdk.p1_p8.v1" as const;
export const F40_CLOUD_EVENT_TYPE =
  "com.atelier.r36.final_platform_integration_p5_atelier_creative_s.v1" as const;

export const PLATFORM_BINDING_STATUSES = [
  "active",
  "degraded",
  "paused",
  "archived",
] as const;

export const TARGET_REPOS = [
  "R05",
  "R09",
  "R17",
  "R23",
  "R30",
  "R36",
  "R03",
  "R38",
  "R22",
  "R08",
  "R07",
  "R16",
  "R24",
] as const;

export const DEFAULT_PLATFORM_ID = "P5-atelier-creative-studio" as const;
export const DEFAULT_PARTICIPATING_REPOS: readonly string[] = [
  "R05",
  "R09",
  "R17",
  "R23",
  "R30",
  "R36",
];

export const PlatformBindingStatusSchema = z.enum(PLATFORM_BINDING_STATUSES);
export type PlatformBindingStatus = z.infer<typeof PlatformBindingStatusSchema>;

export const TargetRepoSchema = z.enum(TARGET_REPOS);
export type TargetRepo = z.infer<typeof TargetRepoSchema>;

export const PlatformBindingCreateSchema = z.object({
  platformId: z.string().min(1).default(DEFAULT_PLATFORM_ID),
  participatingRepos: z
    .array(z.string().min(1))
    .min(1)
    .default([...DEFAULT_PARTICIPATING_REPOS]),
  standaloneGuarantee: z.boolean().default(true),
  zedToken: z.string().min(1).optional(),
});
export type PlatformBindingCreateInput = z.input<
  typeof PlatformBindingCreateSchema
>;
export type PlatformBindingCreate = z.output<
  typeof PlatformBindingCreateSchema
>;

export const PlatformBindingPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: PlatformBindingStatusSchema.optional(),
  zedToken: z.string().min(1).optional(),
});
export type PlatformBindingPatchInput = z.input<
  typeof PlatformBindingPatchSchema
>;
export type PlatformBindingPatch = z.output<typeof PlatformBindingPatchSchema>;

export const DispatchPlatformEventSchema = z.object({
  bindingId: z.string().min(1),
  targetRepo: TargetRepoSchema,
  eventType: z.string().min(1),
  simulatePeerOutage: z.boolean().default(false),
  payload: z.record(z.string(), z.unknown()).default({}),
});
export type DispatchPlatformEventInput = z.input<
  typeof DispatchPlatformEventSchema
>;
export type DispatchPlatformEvent = z.output<
  typeof DispatchPlatformEventSchema
>;
