import { z } from "zod";

export const CreateWcagAuditorSchema = z.object({
  name: z.string().min(1).max(120),
  wcagLevel: z.enum(["AA", "AAA"]).default("AA"),
  viewports: z
    .array(z.number().int().min(320).max(2560))
    .min(1)
    .default([375, 1440]),
  maxHorizontalOverflowPx: z.number().int().min(0).max(20).default(0),
  autoGeneratePatches: z.boolean().default(true),
});

export const UpdateWcagAuditorSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().min(1).max(120).optional(),
  wcagLevel: z.enum(["AA", "AAA"]).optional(),
  viewports: z.array(z.number().int().min(320).max(2560)).min(1).optional(),
  maxHorizontalOverflowPx: z.number().int().min(0).max(20).optional(),
  autoGeneratePatches: z.boolean().optional(),
  status: z.enum(["active", "paused", "archived"]).optional(),
});

export const WcagElementSchema = z.object({
  selector: z.string().min(1),
  tag: z.string().min(1),
  foregroundHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#111827"),
  backgroundHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#ffffff"),
  isLargeText: z.boolean().default(false),
  ariaLabel: z.string().optional(),
  altText: z.string().optional(),
  boundingBox: z.object({
    x: z.number(),
    width: z.number().min(0),
  }),
});

export const RunWcagAuditSchema = z.object({
  viewportWidth: z.number().int().min(320).max(2560).default(375),
  elements: z.array(WcagElementSchema).min(1),
});

export type CreateWcagAuditorInput = z.infer<typeof CreateWcagAuditorSchema>;
export type UpdateWcagAuditorInput = z.infer<typeof UpdateWcagAuditorSchema>;
export type WcagElementInput = z.infer<typeof WcagElementSchema>;
export type RunWcagAuditInput = z.infer<typeof RunWcagAuditSchema>;

export type WcagLevel = "AA" | "AAA";
export type WcagAuditorStatus = "active" | "paused" | "archived";

export interface WcagAuditorPayload {
  name: string;
  wcagLevel: WcagLevel;
  viewports: number[];
  maxHorizontalOverflowPx: number;
  autoGeneratePatches: boolean;
}

export interface WcagViolation {
  selector: string;
  tag: string;
  kind: "contrast" | "aria" | "alt" | "overflow";
  message: string;
  measuredValue: number;
  thresholdValue: number;
}

export interface WcagAutoPatch {
  selector: string;
  patchType: "css" | "aria" | "alt";
  patch: string;
  reason: string;
}

export interface WcagAuditExecutionResult {
  auditId: string;
  auditorId: string;
  tenantId: string;
  viewportWidth: number;
  wcagLevel: WcagLevel;
  contrastFailures: number;
  ariaViolations: number;
  horizontalOverflowPx: number;
  passed: boolean;
  auditSha256: string;
  violations: WcagViolation[];
  patches: WcagAutoPatch[];
  latencyMs: number;
  createdAt: number;
}
