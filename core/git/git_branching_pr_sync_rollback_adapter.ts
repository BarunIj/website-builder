import { sha256Checksum } from "../../src/server/prod/runtime_primitives";
import type {
  GitBranchPrSyncCreateInput,
  GitCandidateCommit,
  GitQueryFilter,
} from "./git_branching_pr_sync_rollback_schema";

export const MAX_QUERY_MEMORY_CEILING_MB = 512;

export interface RankedGitCommit {
  sha: string;
  parentSha?: string;
  branch: string;
  author: string;
  title: string;
  rrfScore: number;
}

export interface QueryPlannerCostEstimate {
  inputCardinality: number;
  postBitmapCardinality: number;
  postPredicateCardinality: number;
  pushedDownPredicates: string[];
  estimatedCostUnits: number;
  memoryBudgetMb: number;
  spillToDiskTriggered: boolean;
}

export interface GitSyncPlanResult {
  operation: GitBranchPrSyncCreateInput["operation"];
  baseBranch: string;
  headBranch: string;
  targetCommitSha: string;
  rollbackTargetSha?: string;
  rankedCommits: RankedGitCommit[];
  nextCursor: string | null;
  hasMore: boolean;
  filteredOutCount: number;
  plannerCost: QueryPlannerCostEstimate;
  own13Contract: {
    designTokensVersion: "contracts.design.tokens.dtcg.v1";
    astTaggerVersion: "contracts.ast.tagger.v1";
  };
  planDigest: string;
  deterministicFallback: boolean;
}

export interface GitBranchPrSyncAdapter {
  planAndExecute(input: GitBranchPrSyncCreateInput): GitSyncPlanResult;
}

export function encodeOpaqueCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

export function decodeOpaqueCursor(cursor?: string): number {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    ) as { offset?: unknown };
    if (
      typeof parsed.offset === "number" &&
      Number.isInteger(parsed.offset) &&
      parsed.offset >= 0
    ) {
      return parsed.offset;
    }
    return 0;
  } catch {
    return 0;
  }
}

export function applyPredicatePushdown(
  candidates: readonly GitCandidateCommit[],
  filters?: GitQueryFilter,
): { matched: GitCandidateCommit[]; pushedDownPredicates: string[] } {
  const pushedDownPredicates: string[] = [];
  let matched = [...candidates];

  if (!filters) {
    return { matched, pushedDownPredicates };
  }
  if (filters.branch) {
    pushedDownPredicates.push(`branch=${filters.branch}`);
    matched = matched.filter((c) => c.branch === filters.branch);
  }
  if (filters.author) {
    pushedDownPredicates.push(`author=${filters.author}`);
    matched = matched.filter((c) => c.author === filters.author);
  }
  if (filters.minCommittedAtMs !== undefined) {
    pushedDownPredicates.push(`committedAtMs>=${filters.minCommittedAtMs}`);
    matched = matched.filter(
      (c) => c.committedAtMs >= filters.minCommittedAtMs!,
    );
  }
  if (filters.filePathPrefix) {
    pushedDownPredicates.push(`filePathPrefix=${filters.filePathPrefix}`);
    matched = matched.filter((c) =>
      c.filePaths.some((fp) => fp.startsWith(filters.filePathPrefix!)),
    );
  }
  return { matched, pushedDownPredicates };
}

export class DefaultGitBranchPrSyncAdapter implements GitBranchPrSyncAdapter {
  planAndExecute(input: GitBranchPrSyncCreateInput): GitSyncPlanResult {
    if (input.simulateDegraded) {
      throw new Error("OWN13_GIT_SYNC_POOL_UNAVAILABLE");
    }

    // 1. R22 pre-filter permission bitmap intersection
    const bitmapAllowed = input.candidates.filter((c) => c.allowedTenantBit);
    const filteredOutCount = input.candidates.length - bitmapAllowed.length;

    // 2. Cost-based predicate pushdown
    const { matched, pushedDownPredicates } = applyPredicatePushdown(
      bitmapAllowed,
      input.filters,
    );

    // 3. Hard 512 MB per-query memory ceiling with spill-to-disk flag
    const spillToDiskTriggered =
      input.estimatedWorkingSetMb > MAX_QUERY_MEMORY_CEILING_MB;
    const effectiveMemoryMb = Math.min(
      input.estimatedWorkingSetMb,
      MAX_QUERY_MEMORY_CEILING_MB,
    );

    // 4. Reciprocal Rank Fusion (k = 60)
    const k = 60;
    const allRanked: RankedGitCommit[] = matched
      .map((c) => ({
        sha: c.sha,
        parentSha: c.parentSha,
        branch: c.branch,
        author: c.author,
        title: c.title,
        rrfScore: Number(
          (1 / (k + c.lexicalRank) + 1 / (k + c.recencyRank)).toFixed(6),
        ),
      }))
      .sort((a, b) => b.rrfScore - a.rrfScore || a.sha.localeCompare(b.sha));

    // 5. Opaque cursor pagination
    const offset = decodeOpaqueCursor(input.cursor);
    const limit = input.limit ?? 25;
    const page = allRanked.slice(offset, offset + limit);
    const hasMore = offset + limit < allRanked.length;
    const nextCursor = hasMore ? encodeOpaqueCursor(offset + limit) : null;

    const plannerCost: QueryPlannerCostEstimate = {
      inputCardinality: input.candidates.length,
      postBitmapCardinality: bitmapAllowed.length,
      postPredicateCardinality: matched.length,
      pushedDownPredicates,
      estimatedCostUnits: Number(
        (
          input.candidates.length * 0.25 +
          matched.length * Math.log2(Math.max(2, matched.length)) +
          (spillToDiskTriggered ? 150 : 0)
        ).toFixed(2),
      ),
      memoryBudgetMb: effectiveMemoryMb,
      spillToDiskTriggered,
    };

    const own13Contract = input.own13Contract ?? {
      designTokensVersion: "contracts.design.tokens.dtcg.v1" as const,
      astTaggerVersion: "contracts.ast.tagger.v1" as const,
    };

    return {
      operation: input.operation,
      baseBranch: input.baseBranch,
      headBranch: input.headBranch,
      targetCommitSha: input.targetCommitSha,
      rollbackTargetSha: input.rollbackTargetSha,
      rankedCommits: page,
      nextCursor,
      hasMore,
      filteredOutCount,
      plannerCost,
      own13Contract,
      planDigest: sha256Checksum({
        repoSlug: input.repoSlug,
        operation: input.operation,
        targetCommitSha: input.targetCommitSha,
        page,
        own13Contract,
      }),
      deterministicFallback: false,
    };
  }
}
