import { z } from "zod";

export const F44_FEATURE_ID = "R36-F44" as const;
export const F44_ROUTE =
  "/api/v2/website_builder/zero-overhead-context-budget-token-cost-predictor" as const;
export const F44_ALIAS = "/f44-context-cost-predictor" as const;

export const BudgetStatusSchema = z.enum(["active", "paused", "deleted"]);
export type BudgetStatus = z.infer<typeof BudgetStatusSchema>;

export const BudgetThresholdStatusSchema = z.enum(["OK", "ALERT", "EXCEEDED"]);
export type BudgetThresholdStatus = z.infer<typeof BudgetThresholdStatusSchema>;

export const BudgetCreateSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  maxTokens: z.number().int().positive().max(100_000_000),
  maxCostUsd: z.number().positive().max(1_000_000),
  modelId: z.string().trim().min(1).max(120),
  alertThresholdPct: z.number().min(1).max(100).default(80),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type BudgetCreateInput = z.input<typeof BudgetCreateSchema>;
export type BudgetCreate = z.output<typeof BudgetCreateSchema>;

export const BudgetPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().trim().min(1).max(160).optional(),
  maxTokens: z.number().int().positive().max(100_000_000).optional(),
  maxCostUsd: z.number().positive().max(1_000_000).optional(),
  modelId: z.string().trim().min(1).max(120).optional(),
  alertThresholdPct: z.number().min(1).max(100).optional(),
  status: z.enum(["active", "paused"]).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type BudgetPatchInput = z.input<typeof BudgetPatchSchema>;
export type BudgetPatch = z.output<typeof BudgetPatchSchema>;

export const EstimateCostSchema = z.object({
  budgetId: z.string().trim().min(1).max(128),
  modelId: z.string().trim().min(1).max(120).optional(),
  sourceText: z.string().min(1),
  expectedOutputTokens: z.number().int().min(0).max(10_000_000).default(0),
  actualTokensOptional: z.number().int().min(0).max(100_000_000).optional(),
});
export type EstimateCostInput = z.input<typeof EstimateCostSchema>;
export type EstimateCost = z.output<typeof EstimateCostSchema>;

export interface BudgetRecord {
  id: string;
  tenantId: string;
  name: string;
  maxTokens: number;
  maxCostUsd: number;
  modelId: string;
  alertThresholdPct: number;
  status: BudgetStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
  deletedAt?: string | null;
  metadata?: Record<string, unknown>;
}

export interface CostEstimateRecord {
  id: string;
  tenantId: string;
  budgetId: string;
  modelId: string;
  estimatedInputTokens: number;
  expectedOutputTokens: number;
  estimatedTotalTokens: number;
  actualTokens: number | null;
  estimatedInputCostUsd: number;
  estimatedOutputCostUsd: number;
  estimatedTotalCostUsd: number;
  driftPct: number | null;
  thresholdStatus: BudgetThresholdStatus;
  utilizationPct: number;
  sha256: string;
  previousHash: string | null;
  createdAt: string;
  createdBy: string;
}
