import { z } from "zod";

export const FEATURE_ID_F17 = "R36-F17" as const;
export const CONTRACT_F17 = "internal.core.v1" as const;
export const CLOUD_EVENT_TYPE_F17 =
  "com.atelier.r36.postgres_object_store_partitioning_backup.v1" as const;

export const RangeGranularitySchema = z.enum(["daily", "weekly", "monthly"]);
export type RangeGranularity = z.infer<typeof RangeGranularitySchema>;

export const PartitionCatalogCreateSchema = z.object({
  tableName: z
    .string()
    .min(2)
    .max(64)
    .regex(/^[a-z][a-z0-9_]*$/),
  shardCount: z.number().int().min(2).max(256).default(16),
  rangeGranularity: RangeGranularitySchema.default("monthly"),
  timestampIso: z.string().min(10),
  retentionDays: z.number().int().min(1).max(3650).default(90),
  objectStoreBucket: z.string().min(3).max(128).default("s3://wb-prod-backups"),
  rowCountEstimate: z.number().int().min(0).default(10000),
  sizeBytesEstimate: z.number().int().min(0).default(1048576),
  simulateDegraded: z.boolean().optional(),
});

export type PartitionCatalogCreateInput = z.input<
  typeof PartitionCatalogCreateSchema
>;
export type PartitionCatalogCreateParsed = z.infer<
  typeof PartitionCatalogCreateSchema
>;

export const PartitionCatalogPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  retentionDays: z.number().int().min(1).max(3650).optional(),
  status: z.enum(["active", "archiving", "degraded_fallback"]).optional(),
});

export type PartitionCatalogPatchInput = z.input<
  typeof PartitionCatalogPatchSchema
>;
export type PartitionCatalogPatchParsed = z.infer<
  typeof PartitionCatalogPatchSchema
>;

export const PartitionRouteQuerySchema = z.object({
  tableName: z.string().min(2),
  tenantKey: z.string().min(1),
  shardCount: z.number().int().min(2).max(256).default(16),
  rangeGranularity: RangeGranularitySchema.default("monthly"),
  timestampIso: z.string().min(10),
});

export type PartitionRouteQueryInput = z.input<
  typeof PartitionRouteQuerySchema
>;
export type PartitionRouteQueryParsed = z.infer<
  typeof PartitionRouteQuerySchema
>;
