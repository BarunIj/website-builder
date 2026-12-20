import { z } from "zod";

export const FEATURE_ID = "R36-F25" as const;
export const CONTRACT_ID = "OWN-14" as const;
export const CONTRACT_SCHEMA = "contracts.telemetry.otel.v1" as const;
export const CLOUDEVENT_TYPE =
  "com.atelier.r36.r16_feature_flags_controlled_rollout_sdk.v1" as const;

export const FlagKeySchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{1,63}$/, "Invalid flagKey format");

export const FlagVariantSchema = z.object({
  name: z.string().min(1).max(64),
  weightBps: z.number().int().min(0).max(10000),
});

export const TargetingRuleOperatorSchema = z.enum(["eq", "in", "prefix"]);

export const TargetingRuleSchema = z.object({
  id: z.string().min(1).max(64),
  attribute: z.string().min(1).max(64),
  operator: TargetingRuleOperatorSchema,
  values: z.array(z.string().min(1)).min(1),
  forceVariant: z.string().min(1).max(64),
});

export const FlagStatusSchema = z.enum(["active", "paused", "archived"]);

export const FeatureFlagCreateSchema = z.object({
  flagKey: FlagKeySchema,
  description: z.string().max(500).default(""),
  killSwitch: z.boolean().default(false),
  defaultVariant: z.string().min(1).max(64).default("control"),
  variants: z.array(FlagVariantSchema).min(1),
  targetingRules: z.array(TargetingRuleSchema).default([]),
});

export const FeatureFlagPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: FlagStatusSchema.optional(),
  description: z.string().max(500).optional(),
  defaultVariant: z.string().min(1).max(64).optional(),
  killSwitch: z.boolean().optional(),
  variants: z.array(FlagVariantSchema).min(1).optional(),
  targetingRules: z.array(TargetingRuleSchema).optional(),
});

export const FlagAttributeValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
]);

export const EvaluateFlagSchema = z.object({
  flagKey: FlagKeySchema,
  subjectKey: z.string().min(1).max(256),
  attributes: z.record(z.string(), FlagAttributeValueSchema).optional(),
  recordExposure: z.boolean().default(true),
  idempotencyKey: z.string().min(1).max(256).optional(),
});

export type FlagVariant = z.infer<typeof FlagVariantSchema>;
export type TargetingRuleOperator = z.infer<typeof TargetingRuleOperatorSchema>;
export type TargetingRule = z.infer<typeof TargetingRuleSchema>;
export type FlagStatus = z.infer<typeof FlagStatusSchema>;
export type FeatureFlagCreateInput = z.input<typeof FeatureFlagCreateSchema>;
export type FeatureFlagConfig = z.output<typeof FeatureFlagCreateSchema>;
export type FeatureFlagPatchInput = z.infer<typeof FeatureFlagPatchSchema>;
export type EvaluateFlagInput = z.input<typeof EvaluateFlagSchema>;
export type EvaluateFlagParsed = z.output<typeof EvaluateFlagSchema>;
