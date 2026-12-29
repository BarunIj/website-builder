import { z } from "zod";

export const RebaseModeSchema = z.enum([
  "three_way_ast_rebase",
  "fast_forward",
]);

export const CreateGithubPrSyncSchema = z.object({
  name: z.string().trim().min(1).max(120),
  repoOwner: z.string().trim().min(1).max(80),
  repoName: z.string().trim().min(1).max(100),
  baseBranch: z.string().trim().min(1).max(80).default("main"),
  protectMainBranch: z.boolean().default(true),
  maxFilesPerPr: z.number().int().min(1).max(100).default(25),
});

export type CreateGithubPrSyncInput = z.input<typeof CreateGithubPrSyncSchema>;

export interface GithubPrSyncPayload {
  name: string;
  repoOwner: string;
  repoName: string;
  baseBranch: string;
  protectMainBranch: boolean;
  maxFilesPerPr: number;
}

export const UpdateGithubPrSyncSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().trim().min(1).max(120).optional(),
  baseBranch: z.string().trim().min(1).max(80).optional(),
  protectMainBranch: z.boolean().optional(),
  maxFilesPerPr: z.number().int().min(1).max(100).optional(),
  status: z.enum(["active", "paused", "archived"]).optional(),
});

export type UpdateGithubPrSyncInput = z.input<typeof UpdateGithubPrSyncSchema>;

export const SyncPrSchema = z.object({
  branchName: z.string().trim().min(1).max(120),
  title: z.string().trim().min(1).max(200),
  changedFiles: z.array(z.string().trim().min(1)).min(1).max(200),
  hasMergeConflict: z.boolean().default(false),
  simulateFailure: z.boolean().default(false),
});

export type SyncPrInput = z.input<typeof SyncPrSchema>;
