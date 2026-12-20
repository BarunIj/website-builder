import { z } from "zod";

export const F39_FEATURE_ID = "R36-F39" as const;
export const F39_CONTRACT = "contracts.desktop.shell.v1" as const;
export const F39_CLOUD_EVENT_TYPE =
  "com.atelier.r36.standalone_desktop_application.v1" as const;

export const OsPlatformSchema = z.enum(["windows", "macos", "linux"]);
export type OsPlatform = z.infer<typeof OsPlatformSchema>;

export const KeychainBackendSchema = z.enum([
  "keychain",
  "credential-manager",
  "libsecret",
]);
export type KeychainBackend = z.infer<typeof KeychainBackendSchema>;

export const DesktopSyncStatusSchema = z.enum(["active", "paused", "archived"]);
export type DesktopSyncStatus = z.infer<typeof DesktopSyncStatusSchema>;

export const ConflictResolutionStrategySchema = z.enum([
  "last-write-wins",
  "prefer-local",
  "prefer-remote",
]);
export type ConflictResolutionStrategy = z.infer<
  typeof ConflictResolutionStrategySchema
>;

export const DesktopSyncCreateSchema = z.object({
  deviceId: z.string().min(1).max(128),
  osPlatform: OsPlatformSchema,
  airGappedMode: z.boolean().default(false),
  localSeq: z.number().int().min(0).default(0),
  keychainBackend: KeychainBackendSchema,
});
export type DesktopSyncCreateInput = z.infer<typeof DesktopSyncCreateSchema>;

export const DesktopSyncPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: DesktopSyncStatusSchema.optional(),
  localSeq: z.number().int().min(0).optional(),
  airGappedMode: z.boolean().optional(),
});
export type DesktopSyncPatchInput = z.infer<typeof DesktopSyncPatchSchema>;

export const ReconcileDeltaSchema = z.object({
  syncStateId: z.string().min(1).max(128),
  deviceId: z.string().min(1).max(128),
  entityPath: z.string().min(1).max(512),
  localSeq: z.number().int().min(0),
  remoteSeq: z.number().int().min(0),
  strategy: ConflictResolutionStrategySchema.default("last-write-wins"),
});
export type ReconcileDeltaInput = z.infer<typeof ReconcileDeltaSchema>;
