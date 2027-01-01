import { z } from "zod";

export const HYBRID_SEARCH_CONTRACT =
  "contracts.search.hybrid.http.v1" as const;

export const HybridSearchStatusSchema = z.enum([
  "indexed",
  "syncing",
  "degraded_fallback",
]);

export const SearchDocInputSchema = z.object({
  docId: z.string().min(1).max(256),
  readers: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  title: z.string().min(1).max(512),
  content: z.string().min(1).max(100_000),
  embedding: z.array(z.number().finite()).min(1).max(4096).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const HybridSearchCreateSchema = z.object({
  indexName: z.string().min(1).max(128),
  documents: z.array(SearchDocInputSchema).min(1).max(2000),
  query: z.string().min(1).max(2048).optional(),
  queryEmbedding: z.array(z.number().finite()).min(1).max(4096).optional(),
  topK: z.number().int().min(1).max(50).default(10),
  rrfK: z.number().int().min(1).max(200).default(60),
  simulateDegraded: z.boolean().optional(),
});

export const HybridSearchQuerySchema = z.object({
  query: z.string().min(1).max(2048),
  queryEmbedding: z.array(z.number().finite()).min(1).max(4096).optional(),
  topK: z.number().int().min(1).max(50).default(10),
  rrfK: z.number().int().min(1).max(200).default(60),
});

export const HybridSearchPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: HybridSearchStatusSchema.optional(),
});

export type HybridSearchStatus = z.infer<typeof HybridSearchStatusSchema>;
export type SearchDocInput = z.input<typeof SearchDocInputSchema>;
export type SearchDocParsed = z.infer<typeof SearchDocInputSchema>;
export type HybridSearchCreateInput = z.input<typeof HybridSearchCreateSchema>;
export type HybridSearchCreateParsed = z.infer<typeof HybridSearchCreateSchema>;
export type HybridSearchQueryInput = z.input<typeof HybridSearchQuerySchema>;
export type HybridSearchQueryParsed = z.infer<typeof HybridSearchQuerySchema>;
export type HybridSearchPatchInput = z.infer<typeof HybridSearchPatchSchema>;

export interface QuantizedVectorInt8 {
  values: number[];
  scale: number;
  dim: number;
}

export interface HybridSearchHit {
  docId: string;
  title: string;
  snippet: string;
  score: number;
  rrfScore: number;
  bm25Score: number;
  bm25Rank: number;
  annScore: number;
  annRank: number;
  metadata: Record<string, unknown>;
}

export interface HybridSearchResponse {
  hits: HybridSearchHit[];
  totalIndexed: number;
  latencyMs: number;
  contract: typeof HYBRID_SEARCH_CONTRACT;
}
