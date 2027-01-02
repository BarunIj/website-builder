import { z } from "zod";

export const CloudEdgeDeployProviderSchema = z.enum([
  "cloudflare-pages",
  "vercel",
  "fly-io",
  "docker-edge",
]);

export const CloudEdgeDeployStatusSchema = z.enum([
  "queued",
  "deployed",
  "rolled_back",
  "degraded_fallback",
]);

export const DurableQueueJobStatusSchema = z.enum([
  "pending",
  "processing",
  "acked",
  "dead_letter",
]);

export const CloudEdgeDeployCreateSchema = z.object({
  projectId: z.string().min(1).max(128),
  targetProvider: CloudEdgeDeployProviderSchema,
  region: z.string().min(2).max(64).default("iad"),
  artifactDigest: z.string().min(8).max(128),
  webhookUrl: z.string().url().optional(),
  maxRetries: z.number().int().min(0).max(10).default(3),
  simulateDegraded: z.boolean().optional(),
});

export const CloudEdgeDeployPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: CloudEdgeDeployStatusSchema.optional(),
  region: z.string().min(2).max(64).optional(),
});

export const ProcessQueueBatchInputSchema = z.object({
  tenantId: z.string().min(1).max(128),
  actorId: z.string().min(1).max(128),
  limit: z.number().int().min(1).max(200).default(25),
  nowMs: z.number().int().nonnegative().optional(),
  failTargets: z.array(z.string().min(1).max(128)).optional(),
});

export type CloudEdgeDeployProvider = z.infer<
  typeof CloudEdgeDeployProviderSchema
>;
export type CloudEdgeDeployStatus = z.infer<typeof CloudEdgeDeployStatusSchema>;
export type DurableQueueJobStatus = z.infer<typeof DurableQueueJobStatusSchema>;
export type CloudEdgeDeployCreateInput = z.input<
  typeof CloudEdgeDeployCreateSchema
>;
export type CloudEdgeDeployCreateParsed = z.output<
  typeof CloudEdgeDeployCreateSchema
>;
export type CloudEdgeDeployPatchInput = z.infer<
  typeof CloudEdgeDeployPatchSchema
>;
export type ProcessQueueBatchInput = z.input<
  typeof ProcessQueueBatchInputSchema
>;
export type ProcessQueueBatchParsed = z.output<
  typeof ProcessQueueBatchInputSchema
>;

export function buildTargetKey(
  provider: CloudEdgeDeployProvider,
  region: string,
): string {
  return `${provider}:${region}`;
}
