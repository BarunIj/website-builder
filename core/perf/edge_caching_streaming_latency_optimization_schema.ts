import { z } from "zod";

export const F21_FEATURE_ID = "R36-F21";
export const F21_CONTRACT = "internal.core.v1";
export const F21_CLOUD_EVENT_TYPE =
  "com.atelier.r36.edge_caching_streaming_latency_optimization.v1";

export const EdgeCachePolicyCreateSchema = z.object({
  policyName: z.string().min(2).max(120),
  routePattern: z.string().min(1).max(200),
  ttlSeconds: z.number().int().min(1).max(86400).default(300),
  staleWhileRevalidateSeconds: z.number().int().min(0).max(86400).default(60),
  maxEntries: z.number().int().min(10).max(100000).default(1000),
  singleflightEnabled: z.boolean().default(true),
  surrogateTags: z.array(z.string().min(1).max(64)).max(32).default([]),
  baselineP95Ms: z.number().positive().max(60000).default(180),
});

export const EdgeCachePolicyPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["active", "paused", "archived"]).optional(),
  ttlSeconds: z.number().int().min(1).max(86400).optional(),
  staleWhileRevalidateSeconds: z.number().int().min(0).max(86400).optional(),
  singleflightEnabled: z.boolean().optional(),
  surrogateTags: z.array(z.string().min(1).max(64)).max(32).optional(),
});

export const EdgeCacheFetchRequestSchema = z.object({
  cacheKey: z.string().min(1).max(256),
  surrogateTags: z.array(z.string().min(1).max(64)).max(16).default([]),
  ttlSeconds: z.number().int().min(1).max(86400).default(300),
  payload: z.unknown(),
});

export const EdgeCachePurgeRequestSchema = z.object({
  surrogateTag: z.string().min(1).max(64),
});

export const EdgeLatencyBenchmarkSchema = z.object({
  policyId: z.string().min(1),
  baselineP95Ms: z.number().positive().max(60000),
  measuredSamplesMs: z
    .array(z.number().nonnegative().max(60000))
    .min(1)
    .max(500),
});

export type EdgeCachePolicyCreateInput = z.infer<
  typeof EdgeCachePolicyCreateSchema
>;
export type EdgeCachePolicyPatchInput = z.infer<
  typeof EdgeCachePolicyPatchSchema
>;
export type EdgeCacheFetchRequestInput = z.infer<
  typeof EdgeCacheFetchRequestSchema
>;
export type EdgeCachePurgeRequestInput = z.infer<
  typeof EdgeCachePurgeRequestSchema
>;
export type EdgeLatencyBenchmarkInput = z.infer<
  typeof EdgeLatencyBenchmarkSchema
>;
