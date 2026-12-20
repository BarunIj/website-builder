import { z } from "zod";

export const F33_FEATURE_ID = "R36-F33" as const;
export const F33_CONTRACT = "internal.core.v1" as const;
export const F33_CLOUD_EVENT_TYPE =
  "com.atelier.r36.full_i18n_rtl_regional_compliance_pack.v1" as const;

export const ComplianceRegionSchema = z.enum([
  "GLOBAL",
  "EU_GDPR",
  "IN_DPDP",
  "US_CCPA",
  "ME_RTL",
]);

export const BundleStatusSchema = z.enum(["active", "paused", "archived"]);

export const LocaleCodeSchema = z
  .string()
  .trim()
  .min(2)
  .max(35)
  .regex(/^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})*$/, {
    message: "Invalid BCP-47 locale format",
  });

export const I18nBundleCreateSchema = z.object({
  bundleName: z.string().trim().min(1).max(160),
  defaultLocale: LocaleCodeSchema,
  supportedLocales: z.array(LocaleCodeSchema).min(1),
  complianceRegion: ComplianceRegionSchema,
});

export const I18nBundlePatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: BundleStatusSchema.optional(),
  supportedLocales: z.array(LocaleCodeSchema).min(1).optional(),
});

export const UpsertLocaleEntrySchema = z.object({
  bundleId: z.string().trim().min(1).max(128),
  locale: LocaleCodeSchema,
  messageKey: z.string().trim().min(1).max(256),
  messageValue: z.string().max(16_384),
  complianceTag: z.string().trim().min(1).max(64).nullable().optional(),
});

export const CompileLocaleBundleSchema = z.object({
  bundleId: z.string().trim().min(1).max(128),
  locale: LocaleCodeSchema,
});

export type ComplianceRegion = z.infer<typeof ComplianceRegionSchema>;
export type BundleStatus = z.infer<typeof BundleStatusSchema>;
export type I18nBundleCreateInput = z.infer<typeof I18nBundleCreateSchema>;
export type I18nBundlePatchInput = z.infer<typeof I18nBundlePatchSchema>;
export type UpsertLocaleEntryInput = z.infer<typeof UpsertLocaleEntrySchema>;
export type CompileLocaleBundleInput = z.infer<
  typeof CompileLocaleBundleSchema
>;
