import { z } from "zod";

export const GitCandidateCommitSchema = z.object({
  sha: z.string().regex(/^[0-9a-f]{7,40}$/),
  parentSha: z
    .string()
    .regex(/^[0-9a-f]{7,40}$/)
    .optional(),
  branch: z.string().min(1).max(128),
  author: z.string().min(1).max(128).default("system"),
  title: z.string().min(1).max(256),
  filePaths: z.array(z.string().min(1).max(256)).default([]),
  committedAtMs: z.number().int().nonnegative().default(0),
  lexicalRank: z.number().int().min(1).max(10_000),
  recencyRank: z.number().int().min(1).max(10_000),
  allowedTenantBit: z.boolean().default(true),
});

export type GitCandidateCommit = z.infer<typeof GitCandidateCommitSchema>;

export const GitQueryFilterSchema = z.object({
  branch: z.string().min(1).max(128).optional(),
  author: z.string().min(1).max(128).optional(),
  filePathPrefix: z.string().min(1).max(256).optional(),
  minCommittedAtMs: z.number().int().nonnegative().optional(),
});

export type GitQueryFilter = z.infer<typeof GitQueryFilterSchema>;

export const GitBranchPrSyncCreateSchema = z.object({
  repoSlug: z.string().min(3).max(200),
  baseBranch: z.string().min(1).max(128).default("main"),
  headBranch: z.string().min(1).max(128),
  operation: z.enum(["branch_create", "pr_sync", "rollback"]),
  targetCommitSha: z.string().regex(/^[0-9a-f]{7,40}$/),
  rollbackTargetSha: z
    .string()
    .regex(/^[0-9a-f]{7,40}$/)
    .optional(),
  candidates: z.array(GitCandidateCommitSchema).min(1).max(500),
  filters: GitQueryFilterSchema.optional(),
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(25),
  estimatedWorkingSetMb: z.number().nonnegative().max(4096).default(16),
  own13Contract: z
    .object({
      designTokensVersion: z
        .literal("contracts.design.tokens.dtcg.v1")
        .default("contracts.design.tokens.dtcg.v1"),
      astTaggerVersion: z
        .literal("contracts.ast.tagger.v1")
        .default("contracts.ast.tagger.v1"),
    })
    .optional(),
  simulateDegraded: z.boolean().optional(),
});

export type GitBranchPrSyncCreateInput = z.infer<
  typeof GitBranchPrSyncCreateSchema
>;

export const GitBranchPrSyncPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z
    .enum([
      "synced",
      "merged",
      "rolled_back",
      "conflict_detected",
      "degraded_fallback",
    ])
    .optional(),
  targetCommitSha: z
    .string()
    .regex(/^[0-9a-f]{7,40}$/)
    .optional(),
});

export type GitBranchPrSyncPatchInput = z.infer<
  typeof GitBranchPrSyncPatchSchema
>;

export const GitRollbackRequestSchema = z.object({
  expectedVersion: z.number().int().min(1),
  rollbackToSha: z.string().regex(/^[0-9a-f]{7,40}$/),
  reason: z.string().min(3).max(500).default("manual_rollback"),
});

export type GitRollbackRequestInput = z.infer<typeof GitRollbackRequestSchema>;
