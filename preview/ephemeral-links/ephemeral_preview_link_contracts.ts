import { z } from "zod";
import type { FeatureRecord } from "../../src/server/prod/db_repositories";

export const FEATURE_ID_F65 = "R36-F65";

export const TunnelModeSchema = z.enum([
  "cloudflared_quick",
  "cf_pages_snapshot",
  "local_dev",
]);
export type TunnelMode = z.infer<typeof TunnelModeSchema>;

export const PreviewLinkStatusSchema = z.enum([
  "active",
  "paused",
  "revoked",
  "expired",
]);
export type PreviewLinkStatus = z.infer<typeof PreviewLinkStatusSchema>;

export const CreatePreviewLinkSchema = z.object({
  idempotencyKey: z.string().min(1).max(128),
  name: z.string().min(1).max(200),
  projectId: z.string().min(1).max(128).default("default"),
  tunnelMode: TunnelModeSchema.default("cloudflared_quick"),
  ttlSeconds: z
    .number()
    .int()
    .min(60)
    .max(60 * 60 * 24 * 7)
    .default(3600),
  snapshotUrl: z.string().url().optional(),
  password: z.string().min(4).max(128).optional(),
  notes: z.string().max(1000).optional(),
});
export type CreatePreviewLinkInput = z.input<typeof CreatePreviewLinkSchema>;

export const UpdatePreviewLinkSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().min(1).max(200).optional(),
  status: PreviewLinkStatusSchema.optional(),
  tunnelMode: TunnelModeSchema.optional(),
  ttlSeconds: z
    .number()
    .int()
    .min(60)
    .max(60 * 60 * 24 * 7)
    .optional(),
  snapshotUrl: z.string().url().optional(),
  notes: z.string().max(1000).optional(),
});
export type UpdatePreviewLinkInput = z.input<typeof UpdatePreviewLinkSchema>;

export const VerifyPreviewAccessSchema = z.object({
  token: z.string().min(1),
  signature: z.string().min(1).optional(),
  password: z.string().optional(),
  laptopAsleep: z.boolean().default(false),
});
export type VerifyPreviewAccessInput = z.input<
  typeof VerifyPreviewAccessSchema
>;

export interface PreviewLinkPayload {
  name: string;
  projectId: string;
  tunnelMode: TunnelMode;
  ttlSeconds: number;
  snapshotUrl?: string;
  passwordSalt?: string;
  passwordHash?: string;
  lastTokenSha256?: string;
  lastExpiresAtMs?: number;
  notes?: string;
}

export type PreviewLinkRecord = FeatureRecord<PreviewLinkPayload>;

export interface EphemeralTokenPayload {
  tenantId: string;
  linkId: string;
  expMs: number;
}

export interface MintSignedTokenResult {
  previewUrl: string;
  encryptedToken: string;
  signature: string;
  expiresAtMs: number;
  tokenSha256: string;
  tunnelMode: TunnelMode;
}

export interface VerifyPreviewAccessResult {
  allowed: boolean;
  reason: string;
  accessMode: TunnelMode;
  linkId: string;
  fallbackUsed: boolean;
  expiresAtMs?: number;
  previewUrl?: string;
}
