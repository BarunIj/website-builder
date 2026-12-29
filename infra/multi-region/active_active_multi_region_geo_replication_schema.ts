import { z } from "zod";

export const F36_FEATURE_ID = "R36-F36";
export const F36_CONTRACT = "internal.core.v1";
export const F36_CLOUD_EVENT_TYPE =
  "com.atelier.r36.active_active_multi_region_geo_replication.v1";

export const SUPPORTED_REGIONS = [
  "us-east-1",
  "us-west-2",
  "eu-central-1",
  "ap-south-1",
  "ap-northeast-1",
] as const;

export type SupportedRegion = (typeof SUPPORTED_REGIONS)[number];

export const RegionalShardCreateSchema = z.object({
  shardKey: z
    .string()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9._-]+$/i),
  homeRegion: z.enum(SUPPORTED_REGIONS),
  replicaRegions: z.array(z.enum(SUPPORTED_REGIONS)).min(1).max(4),
  replicationMode: z
    .enum(["active-active", "active-passive"])
    .default("active-active"),
  targetTtfbMs: z.number().int().min(10).max(500).default(80),
});

export const RegionalShardPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["active", "draining", "paused", "archived"]).optional(),
  replicaRegions: z.array(z.enum(SUPPORTED_REGIONS)).min(1).max(4).optional(),
  homeRegion: z.enum(SUPPORTED_REGIONS).optional(),
});

export const ReplicateShardWriteSchema = z.object({
  shardId: z.string().min(1),
  sourceRegion: z.enum(SUPPORTED_REGIONS),
  payload: z.record(z.string(), z.unknown()).default({}),
  simulateRegionOutage: z.enum(SUPPORTED_REGIONS).optional(),
});

export type RegionalShardCreateInput = z.infer<
  typeof RegionalShardCreateSchema
>;
export type RegionalShardPatchInput = z.infer<typeof RegionalShardPatchSchema>;
export type ReplicateShardWriteInput = z.infer<
  typeof ReplicateShardWriteSchema
>;
