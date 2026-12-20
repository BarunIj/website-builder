import { z } from "zod";

export const KitPresetSchema = z.enum(["shadcn", "mui", "custom_dtcg"]);
export type KitPreset = z.infer<typeof KitPresetSchema>;

export const KitStatusSchema = z.enum(["active", "paused", "archived"]);
export type KitStatus = z.infer<typeof KitStatusSchema>;

export const DtcgTokenTypeSchema = z.enum([
  "color",
  "dimension",
  "fontFamily",
  "number",
  "shadow",
]);
export type DtcgTokenType = z.infer<typeof DtcgTokenTypeSchema>;

export const DtcgTokenSchema = z.object({
  $value: z.string().min(1),
  $type: DtcgTokenTypeSchema,
});
export type DtcgToken = z.infer<typeof DtcgTokenSchema>;

export const DEFAULT_ALLOWED_COMPONENTS: string[] = [
  "Button",
  "Card",
  "Dialog",
  "Input",
  "Badge",
];

export const DEFAULT_COMPONENT_PROP_SCHEMAS: Record<string, string[]> = {
  Button: ["variant", "size", "disabled", "onClick", "children"],
  Card: ["className", "children"],
  Input: ["type", "value", "onChange", "placeholder"],
};

export const DEFAULT_DTCG_TOKENS: Record<string, DtcgToken> = {
  "color.primary": { $value: "#2563eb", $type: "color" },
  "spacing.md": { $value: "16px", $type: "dimension" },
};

export const CreateDesignSystemKitSchema = z.object({
  name: z.string().min(1).max(120),
  kitPreset: KitPresetSchema.default("shadcn"),
  allowedComponents: z
    .array(z.string().min(1))
    .default(DEFAULT_ALLOWED_COMPONENTS),
  componentPropSchemas: z
    .record(z.string(), z.array(z.string()))
    .default(DEFAULT_COMPONENT_PROP_SCHEMAS),
  dtcgTokens: z
    .record(z.string(), DtcgTokenSchema)
    .default(DEFAULT_DTCG_TOKENS),
  minReusePct: z.number().int().min(50).max(100).default(95),
});
export type CreateDesignSystemKitInput = z.input<
  typeof CreateDesignSystemKitSchema
>;
export type CreateDesignSystemKitParsed = z.infer<
  typeof CreateDesignSystemKitSchema
>;

export const UpdateDesignSystemKitSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().min(1).max(120).optional(),
  kitPreset: KitPresetSchema.optional(),
  allowedComponents: z.array(z.string().min(1)).optional(),
  componentPropSchemas: z.record(z.string(), z.array(z.string())).optional(),
  dtcgTokens: z.record(z.string(), DtcgTokenSchema).optional(),
  minReusePct: z.number().int().min(50).max(100).optional(),
  status: KitStatusSchema.optional(),
});
export type UpdateDesignSystemKitInput = z.input<
  typeof UpdateDesignSystemKitSchema
>;
export type UpdateDesignSystemKitParsed = z.infer<
  typeof UpdateDesignSystemKitSchema
>;

export const ImportUsageSchema = z.object({
  componentName: z.string().min(1),
  sourceModule: z.string().min(1),
  propsUsed: z.array(z.string()).default([]),
});
export type ImportUsage = z.infer<typeof ImportUsageSchema>;

export const DtcgOverrideSchema = z.object({
  $value: z.string(),
  $type: z.string(),
});
export type DtcgOverride = z.infer<typeof DtcgOverrideSchema>;

export const RunTokenAuditSchema = z.object({
  imports: z.array(ImportUsageSchema).min(1),
  dtcgOverrides: z.record(z.string(), DtcgOverrideSchema).optional(),
  strictTscPropCheck: z.boolean().default(true),
});
export type RunTokenAuditInput = z.input<typeof RunTokenAuditSchema>;
export type RunTokenAuditParsed = z.infer<typeof RunTokenAuditSchema>;

export interface DesignSystemKitPayload {
  name: string;
  kitPreset: KitPreset;
  allowedComponents: string[];
  componentPropSchemas: Record<string, string[]>;
  dtcgTokens: Record<string, DtcgToken>;
  minReusePct: number;
}

export interface DriftingImportIssue {
  componentName: string;
  sourceModule: string;
  reason: string;
}

export interface HallucinatedPropIssue {
  componentName: string;
  sourceModule: string;
  propName: string;
  allowedProps: string[];
}

export interface DtcgTokenViolation {
  tokenName: string;
  reason: string;
  value: string;
  type: string;
}

export interface DesignSystemAuditResult {
  auditId: string;
  tenantId: string;
  kitId: string;
  kitPreset: KitPreset;
  totalImports: number;
  reusedAllowedCount: number;
  componentReusePct: number;
  minReusePct: number;
  driftingImports: DriftingImportIssue[];
  hallucinatedProps: HallucinatedPropIssue[];
  dtcgViolations: DtcgTokenViolation[];
  passed: boolean;
  auditSha256: string;
  createdAtMs: number;
}
