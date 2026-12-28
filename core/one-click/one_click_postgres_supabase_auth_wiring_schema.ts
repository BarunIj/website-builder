import { z } from "zod";

export const ONE_CLICK_WIRING_FEATURE_ID = "R36-F04" as const;

export const ONE_CLICK_WIRING_CLOUD_EVENT_TYPE =
  "com.atelier.r36.one_click_postgres_supabase_auth_wiring.v1" as const;

export const OneClickWiringProviderSchema = z.enum([
  "postgres",
  "supabase",
  "neon",
]);

export const OneClickWiringAuthStrategySchema = z.enum([
  "email_password",
  "oauth_pkce",
  "magic_link",
  "saml_oidc",
]);

export const OneClickWiringStatusSchema = z.enum([
  "planned",
  "wired",
  "degraded_fallback",
]);

export const OneClickWiringCreateSchema = z.object({
  projectName: z.string().min(1).max(128),
  provider: OneClickWiringProviderSchema,
  authStrategy: OneClickWiringAuthStrategySchema,
  enableRls: z.boolean().default(true),
  connectionUri: z.literal("secret://workspace"),
  webhookUrl: z.string().url().optional(),
  tables: z.array(z.string().min(1)).min(1).max(50),
  simulateDegraded: z.boolean().optional(),
});

export const OneClickWiringPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: OneClickWiringStatusSchema.optional(),
  enableRls: z.boolean().optional(),
  tables: z.array(z.string().min(1)).min(1).max(50).optional(),
});

export type OneClickWiringProvider = z.infer<
  typeof OneClickWiringProviderSchema
>;
export type OneClickWiringAuthStrategy = z.infer<
  typeof OneClickWiringAuthStrategySchema
>;
export type OneClickWiringStatus = z.infer<typeof OneClickWiringStatusSchema>;
export type OneClickWiringCreateInput = z.infer<
  typeof OneClickWiringCreateSchema
>;
export type OneClickWiringCreateRawInput = z.input<
  typeof OneClickWiringCreateSchema
>;
export type OneClickWiringPatchInput = z.infer<
  typeof OneClickWiringPatchSchema
>;
