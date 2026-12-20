import { z } from "zod";
import type {
  FeatureRecord,
  PrdRevisionRow,
} from "../../src/server/prod/db_repositories";

export const PRD_PLANNER_FEATURE_ID = "R36-F62" as const;

export const PrdPlannerStatusSchema = z.enum(["draft", "active", "archived"]);
export type PrdPlannerStatus = z.infer<typeof PrdPlannerStatusSchema>;

export const PrdGraphNodeSchema = z.object({
  id: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(256),
  layer: z.string().trim().min(1).max(64),
});
export type PrdGraphNode = z.infer<typeof PrdGraphNodeSchema>;

export const PrdGraphEdgeSchema = z.object({
  from: z.string().trim().min(1).max(128),
  to: z.string().trim().min(1).max(128),
  relation: z.string().trim().min(1).max(128),
});
export type PrdGraphEdge = z.infer<typeof PrdGraphEdgeSchema>;

export const CreatePrdPlannerSchema = z.object({
  name: z.string().trim().min(1).max(200),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  description: z.string().max(4000).default(""),
  status: PrdPlannerStatusSchema.default("draft"),
  targetStack: z.string().trim().max(256).default("typescript-fullstack"),
  defaultBuildNow: z.boolean().default(false),
});
export type CreatePrdPlannerInput = z.input<typeof CreatePrdPlannerSchema>;
export type ParsedCreatePrdPlannerInput = z.infer<
  typeof CreatePrdPlannerSchema
>;

export const UpdatePrdPlannerSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(4000).optional(),
  status: PrdPlannerStatusSchema.optional(),
  targetStack: z.string().trim().max(256).optional(),
  defaultBuildNow: z.boolean().optional(),
});
export type UpdatePrdPlannerInput = z.input<typeof UpdatePrdPlannerSchema>;
export type ParsedUpdatePrdPlannerInput = z.infer<
  typeof UpdatePrdPlannerSchema
>;

export const GeneratePrdSpecSchema = z.object({
  prompt: z.string().trim().min(1).max(20_000),
  nodes: z.array(PrdGraphNodeSchema).min(1).max(500),
  edges: z.array(PrdGraphEdgeSchema).max(2_000).default([]),
  buildNow: z.boolean().default(false),
});
export type GeneratePrdSpecInput = z.input<typeof GeneratePrdSpecSchema>;
export type ParsedGeneratePrdSpecInput = z.infer<typeof GeneratePrdSpecSchema>;

export interface PrdPlannerPayload {
  name: string;
  description: string;
  targetStack: string;
  defaultBuildNow: boolean;
  createdBy: string;
  updatedBy: string;
}

export type PrdPlannerRecord = FeatureRecord<PrdPlannerPayload>;

export interface GeneratedPrdSpecResult {
  plannerId: string;
  revision: PrdRevisionRow;
  markdown: string;
  markdownBytes: number;
  specSha256: string;
  nodeCount: number;
  edgeCount: number;
  topologicalOrder: string[];
  buildPlanReady: boolean;
  estimatedRestartReductionPct: number;
  latencyMs: number;
}
