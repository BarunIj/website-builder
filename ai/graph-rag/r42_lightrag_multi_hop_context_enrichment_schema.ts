import { z } from "zod";

export const R36_F28_FEATURE_ID = "R36-F28";
export const R36_F28_CONTRACT_ID = "OWN-08";
export const R36_F28_CONTRACT_VERSION = "contracts.rag.graph.http.v1";
export const R36_F28_CLOUDEVENT_TYPE =
  "com.atelier.r36.r42_lightrag_multi_hop_context_enrichment.v1";
export const R36_F28_CLOUDEVENT_SOURCE =
  "/ai/graph-rag/r42_lightrag_multi_hop_context_enrichment";

export const GraphIndexStatusSchema = z.enum([
  "active",
  "indexing",
  "paused",
  "deleted",
]);

export const GraphIndexCreateSchema = z.object({
  indexName: z.string().trim().min(1).max(120),
  domainNamespace: z.string().trim().min(1).max(120),
  maxHops: z.number().int().min(1).max(4).default(2),
  decayFactor: z.number().min(0.1).max(1).default(0.7),
});

export const GraphIndexPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: GraphIndexStatusSchema.optional(),
  maxHops: z.number().int().min(1).max(4).optional(),
  decayFactor: z.number().min(0.1).max(1).optional(),
});

export const GraphTripleEdgeSchema = z.object({
  sourceEntity: z.string().trim().min(1).max(200),
  relation: z.string().trim().min(1).max(120),
  targetEntity: z.string().trim().min(1).max(200),
  weight: z.number().positive().default(1.0),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const IngestTripleSchema = z.object({
  edges: z.array(GraphTripleEdgeSchema).min(1).max(500),
});

export const MultiHopQuerySchema = z.object({
  seedEntities: z.array(z.string().trim().min(1).max(200)).min(1).max(50),
  maxHops: z.number().int().min(1).max(4).default(2),
  topK: z.number().int().min(1).max(50).default(10),
});

export type GraphIndexStatus = z.infer<typeof GraphIndexStatusSchema>;
export type GraphIndexCreateInput = z.input<typeof GraphIndexCreateSchema>;
export type GraphIndexPatchInput = z.input<typeof GraphIndexPatchSchema>;
export type GraphTripleEdgeInput = z.input<typeof GraphTripleEdgeSchema>;
export type IngestTripleInput = z.input<typeof IngestTripleSchema>;
export type MultiHopQueryInput = z.input<typeof MultiHopQuerySchema>;

export interface GraphIndexPayload {
  indexName: string;
  domainNamespace: string;
  maxHops: number;
  decayFactor: number;
}
