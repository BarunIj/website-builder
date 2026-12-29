import { z } from "zod";

export const F34_FEATURE_ID = "R36-F34" as const;
export const F34_CONTRACT = "internal.core.v1" as const;
export const F34_CLOUD_EVENT_TYPE =
  "com.atelier.r36.offline_first_responsive_pwa_push_alerts.v1" as const;

export const PwaCacheStrategySchema = z.enum([
  "stale-while-revalidate",
  "network-first",
  "cache-first",
]);

export const PwaCursorStatusSchema = z.enum(["active", "paused", "archived"]);

export const PwaOfflineOperationSchema = z.enum(["create", "update", "delete"]);

export const PwaCursorCreateSchema = z.object({
  deviceId: z.string().min(1).max(160),
  appName: z.string().min(1).max(120),
  startUrl: z.string().min(1).max(256).default("/"),
  themeColor: z
    .string()
    .regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/)
    .default("#0f172a"),
  cacheStrategy: PwaCacheStrategySchema.default("stale-while-revalidate"),
});

export const PwaCursorPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: PwaCursorStatusSchema.optional(),
  cacheStrategy: PwaCacheStrategySchema.optional(),
});

export const EnqueueOfflineMutationSchema = z.object({
  cursorId: z.string().min(1).max(160),
  clientSeq: z.number().int().min(1),
  operation: PwaOfflineOperationSchema,
  entityPath: z.string().min(1).max(512),
  payload: z.unknown(),
});

export const SyncCursorSchema = z.object({
  cursorId: z.string().min(1).max(160),
});

export type PwaCacheStrategy = z.infer<typeof PwaCacheStrategySchema>;
export type PwaCursorStatus = z.infer<typeof PwaCursorStatusSchema>;
export type PwaOfflineOperation = z.infer<typeof PwaOfflineOperationSchema>;
export type PwaCursorCreateInput = z.input<typeof PwaCursorCreateSchema>;
export type PwaCursorCreateParsed = z.infer<typeof PwaCursorCreateSchema>;
export type PwaCursorPatchInput = z.input<typeof PwaCursorPatchSchema>;
export type EnqueueOfflineMutationInput = z.input<
  typeof EnqueueOfflineMutationSchema
>;
export type SyncCursorInput = z.input<typeof SyncCursorSchema>;
