import { z } from "zod";

export const AuthProviderSchema = z.enum(["better-auth", "supabase-auth"]);
export type AuthProvider = z.infer<typeof AuthProviderSchema>;

export const BillingProviderSchema = z.enum(["stripe"]);
export type BillingProvider = z.infer<typeof BillingProviderSchema>;

export const ScaffoldPackStatusSchema = z.enum([
  "active",
  "paused",
  "archived",
]);
export type ScaffoldPackStatus = z.infer<typeof ScaffoldPackStatusSchema>;

export const StripeWebhookEventSchema = z.enum([
  "checkout.session.completed",
  "invoice.paid",
  "customer.subscription.deleted",
]);
export type StripeWebhookEvent = z.infer<typeof StripeWebhookEventSchema>;

export const DEFAULT_RBAC_ROLES = [
  "owner",
  "admin",
  "editor",
  "viewer",
] as const;

export const CreateScaffoldPackSchema = z.object({
  name: z.string().trim().min(1).max(120),
  authProvider: AuthProviderSchema.default("better-auth"),
  billingProvider: BillingProviderSchema.default("stripe"),
  rbacRoles: z
    .array(z.string().trim().min(1).max(40))
    .min(1)
    .default([...DEFAULT_RBAC_ROLES]),
  enableR22RebacHook: z.boolean().default(true),
  enableLocalStripeCliMock: z.boolean().default(true),
});

export type CreateScaffoldPackInput = z.input<typeof CreateScaffoldPackSchema>;

export const UpdateScaffoldPackSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  status: ScaffoldPackStatusSchema.optional(),
  authProvider: AuthProviderSchema.optional(),
  rbacRoles: z.array(z.string().trim().min(1).max(40)).min(1).optional(),
  enableLocalStripeCliMock: z.boolean().optional(),
  expectedVersion: z.number().int().min(1),
});

export type UpdateScaffoldPackInput = z.input<typeof UpdateScaffoldPackSchema>;

export const GenerateScaffoldSchema = z.object({
  packId: z.string().trim().min(1),
  appName: z.string().trim().min(1).max(80),
  stripeWebhookSecret: z.string().min(16).optional(),
  simulateWebhookEvent: StripeWebhookEventSchema.optional(),
});

export type GenerateScaffoldInput = z.input<typeof GenerateScaffoldSchema>;

export interface ScaffoldPackPayload {
  authProvider: AuthProvider;
  billingProvider: BillingProvider;
  rbacRoles: string[];
  enableR22RebacHook: boolean;
  enableLocalStripeCliMock: boolean;
  lastRunId?: string;
  lastManifestSha256?: string;
  totalRuns: number;
}
