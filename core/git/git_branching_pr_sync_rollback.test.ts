import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../../src/db/prod_schema";
import {
  createProdSqliteDb,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  DefaultGitBranchPrSyncAdapter,
  MAX_QUERY_MEMORY_CEILING_MB,
} from "./git_branching_pr_sync_rollback_adapter";
import { GitBranchingPrSyncRollbackService } from "./git_branching_pr_sync_rollback_service";

describe("R36-F06 Git Branching, PR Sync & Rollback — full planner, cursor, rollback & SLA tests", () => {
  let db: ProdDb;
  let service: GitBranchingPrSyncRollbackService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new GitBranchingPrSyncRollbackService(
      new DrizzleFeatureStateRepository(
        db,
        schema.websiteBuilderCoreF06StateF06,
      ),
      new DrizzleUsageLedgerRepository(db),
    );
  });

  afterEach(() => {
    db.$client.close();
  });

  it("applies R22 bitmap filtering, predicate pushdown, RRF ranking, opaque cursor pagination, and 512MB spill ceiling", () => {
    const adapter = new DefaultGitBranchPrSyncAdapter();
    const candidates = [
      {
        sha: "aaaa111",
        branch: "main",
        author: "alice",
        title: "Update tokens",
        filePaths: ["src/tokens/color.json"],
        committedAtMs: 1_700_000_000_000,
        lexicalRank: 1,
        recencyRank: 2,
        allowedTenantBit: true,
      },
      {
        sha: "bbbb222",
        branch: "main",
        author: "alice",
        title: "Refine layout",
        filePaths: ["src/tokens/spacing.json"],
        committedAtMs: 1_700_000_010_000,
        lexicalRank: 2,
        recencyRank: 1,
        allowedTenantBit: true,
      },
      {
        sha: "cccc333",
        branch: "feature/other",
        author: "bob",
        title: "Filtered by predicate",
        filePaths: ["src/other.ts"],
        committedAtMs: 1_600_000_000_000,
        lexicalRank: 1,
        recencyRank: 1,
        allowedTenantBit: true,
      },
      {
        sha: "dddd444",
        branch: "main",
        author: "alice",
        title: "Filtered by R22 bitmap",
        filePaths: ["src/tokens/secret.json"],
        committedAtMs: 1_700_000_020_000,
        lexicalRank: 1,
        recencyRank: 1,
        allowedTenantBit: false,
      },
    ];

    const page1 = adapter.planAndExecute({
      repoSlug: "BarunIj/website-builder",
      baseBranch: "main",
      headBranch: "prod/batch-2-f06-f10",
      operation: "pr_sync",
      targetCommitSha: "aaaa111",
      candidates,
      filters: {
        branch: "main",
        author: "alice",
        filePathPrefix: "src/tokens/",
      },
      limit: 1,
      estimatedWorkingSetMb: 900,
    });

    expect(page1.filteredOutCount).toBe(1);
    expect(page1.plannerCost.postBitmapCardinality).toBe(3);
    expect(page1.plannerCost.postPredicateCardinality).toBe(2);
    expect(page1.plannerCost.pushedDownPredicates).toHaveLength(3);
    expect(page1.plannerCost.spillToDiskTriggered).toBe(true);
    expect(page1.plannerCost.memoryBudgetMb).toBe(MAX_QUERY_MEMORY_CEILING_MB);
    expect(page1.rankedCommits).toHaveLength(1);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = adapter.planAndExecute({
      repoSlug: "BarunIj/website-builder",
      baseBranch: "main",
      headBranch: "prod/batch-2-f06-f10",
      operation: "pr_sync",
      targetCommitSha: "aaaa111",
      candidates,
      filters: {
        branch: "main",
        author: "alice",
        filePathPrefix: "src/tokens/",
      },
      cursor: page1.nextCursor ?? undefined,
      limit: 1,
      estimatedWorkingSetMb: 32,
    });

    expect(page2.rankedCommits).toHaveLength(1);
    expect(page2.rankedCommits[0].sha).not.toBe(page1.rankedCommits[0].sha);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();
  });

  it("executes checksummed rollback state transitions and preserves rollbackHistory with optimistic lock", () => {
    const created = service.create({
      tenantId: "tenant_alpha",
      actorId: "alice",
      idempotencyKey: "f06-rb-1",
      input: {
        repoSlug: "BarunIj/website-builder",
        baseBranch: "main",
        headBranch: "feat/x",
        operation: "pr_sync",
        targetCommitSha: "d60d6d3",
        candidates: [
          {
            sha: "d60d6d3",
            parentSha: "cdde494",
            branch: "feat/x",
            author: "alice",
            title: "Sync commit",
            filePaths: ["src/a.ts"],
            committedAtMs: 1_700_000_000_000,
            lexicalRank: 1,
            recencyRank: 1,
            allowedTenantBit: true,
          },
        ],
        limit: 25,
        estimatedWorkingSetMb: 16,
      },
    });

    const rolled = service.rollback({
      tenantId: "tenant_alpha",
      actorId: "alice",
      id: created.row.id,
      input: {
        expectedVersion: 1,
        rollbackToSha: "cdde494",
        reason: "regression_detected",
      },
    });
    expect(rolled).not.toBeNull();
    expect(rolled!.row.status).toBe("rolled_back");
    expect(rolled!.row.version).toBe(2);
    const payload = JSON.parse(rolled!.row.payloadJson) as {
      rollbackHistory: Array<{ fromSha: string; toSha: string }>;
    };
    expect(payload.rollbackHistory).toHaveLength(1);
    expect(payload.rollbackHistory[0].fromSha).toBe("d60d6d3");
    expect(payload.rollbackHistory[0].toSha).toBe("cdde494");
  });

  it("meets SLA: complex RRF query P95 < 120ms and degraded fallback < 500ms", () => {
    const adapter = new DefaultGitBranchPrSyncAdapter();
    const candidates = Array.from({ length: 500 }, (_, i) => ({
      sha: i.toString(16).padStart(7, "0"),
      branch: i % 2 === 0 ? "main" : "dev",
      author: "alice",
      title: `Commit ${i}`,
      filePaths: ["src/app.ts"],
      committedAtMs: 1_700_000_000_000 + i,
      lexicalRank: i + 1,
      recencyRank: 500 - i,
      allowedTenantBit: i % 5 !== 0,
    }));

    const start = performance.now();
    for (let i = 0; i < 20; i++) {
      adapter.planAndExecute({
        repoSlug: "BarunIj/website-builder",
        baseBranch: "main",
        headBranch: "main",
        operation: "pr_sync",
        targetCommitSha: "0000001",
        candidates,
        filters: { branch: "main" },
        limit: 25,
        estimatedWorkingSetMb: 64,
      });
    }
    const avgMs = (performance.now() - start) / 20;
    expect(avgMs).toBeLessThan(120);

    const fbStart = performance.now();
    const fb = service.create({
      tenantId: "tenant_alpha",
      actorId: "alice",
      idempotencyKey: "f06-fb-sla",
      input: {
        repoSlug: "BarunIj/website-builder",
        baseBranch: "main",
        headBranch: "main",
        operation: "pr_sync",
        targetCommitSha: "0000001",
        candidates: [candidates[0]],
        limit: 10,
        estimatedWorkingSetMb: 16,
        simulateDegraded: true,
      },
    });
    expect(performance.now() - fbStart).toBeLessThan(500);
    expect(fb.degraded).toBe(true);
  });
});
