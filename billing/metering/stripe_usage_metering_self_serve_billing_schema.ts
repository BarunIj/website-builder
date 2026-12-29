import { z } from "zod";

export const F20_FEATURE_ID = "R36-F20" as const;
export const F20_EVENT_TYPE =
  "com.atelier.r36.stripe_usage_metering_self_serve_billing.v1" as const;
export const F20_EVENT_SOURCE = "/atelier/r36/f20/billing-metering" as const;

export const PlanTierSchema = z.enum(["free", "pro", "enterprise"]);
export type PlanTier = z.infer<typeof PlanTierSchema>;

export const BillingEntitlementStatusSchema = z.enum([
  "active",
  "past_due",
  "canceled",
  "degraded_fallback",
]);
export type BillingEntitlementStatus = z.infer<
  typeof BillingEntitlementStatusSchema
>;

export const BillingEntitlementCreateSchema = z.object({
  planTier: PlanTierSchema,
  windowKey: z.string().regex(/^\d{4}-\d{2}$/),
  metricName: z.string().min(2).max(64).default("ai_tokens_1k"),
  usageQuantity: z.number().int().min(0).default(0),
  includedQuota: z.number().int().min(0).default(1000),
  overageUnitPriceMicros: z.number().int().min(0).default(2500),
  hardCap: z.number().int().min(0).optional(),
  simulateDegraded: z.boolean().optional(),
});
export type BillingEntitlementCreateInput = z.infer<
  typeof BillingEntitlementCreateSchema
>;

export const BillingEntitlementPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  planTier: PlanTierSchema.optional(),
  includedQuota: z.number().int().min(0).optional(),
  status: BillingEntitlementStatusSchema.optional(),
});
export type BillingEntitlementPatchInput = z.infer<
  typeof BillingEntitlementPatchSchema
>;

export const EntitlementCheckInputSchema = z.object({
  metricName: z.string().min(2).max(64),
  windowKey: z.string().regex(/^\d{4}-\d{2}$/),
  requestedUnits: z.number().int().min(1).default(1),
  includedQuota: z.number().int().min(0).default(1000),
  hardCap: z.number().int().min(0).optional(),
});
export type EntitlementCheckInput = z.infer<typeof EntitlementCheckInputSchema>;

export const StripeWebhookInputSchema = z.object({
  rawPayload: z.string().min(2),
  signatureHeader: z.string().min(10),
  toleranceSec: z.number().int().min(10).max(3600).default(300),
});
export type StripeWebhookInput = z.infer<typeof StripeWebhookInputSchema>;
