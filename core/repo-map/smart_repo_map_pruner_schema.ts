import { z } from "zod";

export const RepoFileInputSchema = z.object({
  path: z.string().min(1).max(300),
  content: z.string().max(200_000),
  exports: z.array(z.string().min(1).max(120)).optional(),
});

export type RepoFileInput = z.infer<typeof RepoFileInputSchema>;

export const CreateRepoMapSchema = z.object({
  name: z.string().min(1).max(120),
  workspaceRoot: z.string().min(1).max(260).default("/workspace"),
  maxTokenBudget: z.number().int().min(256).max(500_000).default(16_000),
  enableDynamicSymbolFallback: z.boolean().default(true),
  enableR24SearchHook: z.boolean().default(true),
  packSloMs: z.number().int().min(1).max(5_000).default(100),
});

export type CreateRepoMapInput = z.infer<typeof CreateRepoMapSchema>;

export const UpdateRepoMapSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  status: z.enum(["active", "paused", "archived"]).optional(),
  maxTokenBudget: z.number().int().min(256).max(500_000).optional(),
  enableDynamicSymbolFallback: z.boolean().optional(),
  expectedVersion: z.number().int().min(1),
});

export type UpdateRepoMapInput = z.infer<typeof UpdateRepoMapSchema>;

export const PackContextSchema = z.object({
  repoMapId: z.string().min(1),
  query: z.string().min(1).max(2_000),
  files: z.array(RepoFileInputSchema).min(1).max(1_000),
  tokenBudget: z.number().int().min(128).max(500_000).optional(),
});

export type PackContextInput = z.infer<typeof PackContextSchema>;

export interface RepoMapPayload {
  name: string;
  workspaceRoot: string;
  maxTokenBudget: number;
  enableDynamicSymbolFallback: boolean;
  enableR24SearchHook: boolean;
  packSloMs: number;
}
