import { z } from "zod";
import type { GovernanceCheckRow } from "../../src/server/prod/db_repositories";

export const FEATURE_ID = "R36-F74" as const;

export const LockedRegionSchema = z.object({
  regionId: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(200),
  content: z.string().min(1),
});

export type LockedRegion = z.infer<typeof LockedRegionSchema>;

export const RebacTemplateStatusSchema = z.enum([
  "active",
  "paused",
  "archived",
]);

export type RebacTemplateStatus = z.infer<typeof RebacTemplateStatusSchema>;

export const CreateRebacTemplateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  orgId: z.string().trim().min(1).max(128).default("org-default"),
  allowedRoles: z
    .array(z.string().trim().min(1).max(64))
    .min(1)
    .default(["admin", "editor"]),
  lockedRegions: z.array(LockedRegionSchema).min(1),
  requireCiHashVerification: z.boolean().default(true),
});

export type CreateRebacTemplateInput = z.infer<
  typeof CreateRebacTemplateSchema
>;

export const UpdateRebacTemplateSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  orgId: z.string().trim().min(1).max(128).optional(),
  allowedRoles: z.array(z.string().trim().min(1).max(64)).min(1).optional(),
  lockedRegions: z.array(LockedRegionSchema).min(1).optional(),
  requireCiHashVerification: z.boolean().optional(),
  status: RebacTemplateStatusSchema.optional(),
  expectedVersion: z.number().int().positive(),
});

export type UpdateRebacTemplateInput = z.infer<
  typeof UpdateRebacTemplateSchema
>;

export const SubmittedRegionSchema = z.object({
  regionId: z.string().trim().min(1).max(128),
  content: z.string(),
});

export type SubmittedRegion = z.infer<typeof SubmittedRegionSchema>;

export const VerifyTemplateGovernanceSchema = z.object({
  actorRole: z.string().trim().min(1).max(64),
  submittedRegions: z.array(SubmittedRegionSchema),
  astBypassMarkerDetected: z.boolean().default(false),
});

export type VerifyTemplateGovernanceInput = z.infer<
  typeof VerifyTemplateGovernanceSchema
>;

export interface RebacTemplatePayload {
  name: string;
  orgId: string;
  allowedRoles: string[];
  lockedRegions: LockedRegion[];
  lockedRegionHashes: Record<string, string>;
  shellHashSha256: string;
  requireCiHashVerification: boolean;
}

export interface VerifyTemplateGovernanceResult {
  check: GovernanceCheckRow;
  templateId: string;
  roleAllowed: boolean;
  lockedShellIntact: boolean;
  bypassAttempted: boolean;
  allowed: boolean;
  expectedShellHashSha256: string;
  actualShellHashSha256: string;
  mismatchedRegions: string[];
  missingRegions: string[];
  bypassMarkersFound: string[];
  latencyMs: number;
}

export class RebacTemplateNotFoundError extends Error {
  readonly code = "REBAC_TEMPLATE_NOT_FOUND";
  readonly statusCode = 404;

  constructor(templateId: string) {
    super(`ReBAC template not found: ${templateId}`);
    this.name = "RebacTemplateNotFoundError";
  }
}

export class RebacTemplateValidationError extends Error {
  readonly code = "REBAC_TEMPLATE_VALIDATION_ERROR";
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "RebacTemplateValidationError";
  }
}
