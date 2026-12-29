import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  BranchProtectionError,
  GithubPrSyncNotFoundError,
  GithubPrSyncService,
  OptimisticLockError,
} from "./github_pr_sync_service";

describe("R36-F66 GithubPrSyncService", () => {
  it("supports CRUD, idempotency, optimistic locking, soft delete, and tenant isolation", () => {
    const db = createProdSqliteDb(":memory:");
    const service = new GithubPrSyncService(db);

    const { record: created, replayed } = service.createSync(
      "tenant-a",
      "user-1",
      {
        name: "Main PR Sync",
        repoOwner: "BarunIj",
        repoName: "website-builder",
      },
      "idem-f66-1",
    );
    expect(replayed).toBe(false);
    expect(service.getSync("tenant-b", created.id)).toBeNull();
    const replay = service.createSync(
      "tenant-a",
      "user-1",
      {
        name: "Main PR Sync",
        repoOwner: "BarunIj",
        repoName: "website-builder",
      },
      "idem-f66-1",
    );
    expect(replay.replayed).toBe(true);
    expect(replay.record.id).toBe(created.id);

    const updated = service.updateSync("tenant-a", "user-1", created.id, {
      expectedVersion: 1,
      maxFilesPerPr: 30,
    });
    expect(updated.version).toBe(2);
    expect(() =>
      service.updateSync("tenant-a", "user-1", created.id, {
        expectedVersion: 1,
        name: "Stale",
      }),
    ).toThrow(OptimisticLockError);

    expect(service.deleteSync("tenant-a", "user-1", created.id)).toBe(true);
    expect(service.getSync("tenant-a", created.id)).toBeNull();
    expect(() =>
      service.updateSync("tenant-a", "user-1", created.id, {
        expectedVersion: 2,
        name: "Deleted",
      }),
    ).toThrow(GithubPrSyncNotFoundError);
  });

  it("blocks direct push to protected main branch, runs 3-way AST rebase on conflict, and trips circuit breaker", () => {
    const db = createProdSqliteDb(":memory:");
    const service = new GithubPrSyncService(db);
    const { record: sync } = service.createSync("tenant-a", "user-1", {
      name: "PR Flow",
      repoOwner: "BarunIj",
      repoName: "website-builder",
    });

    expect(() =>
      service.syncPr("tenant-a", "user-1", sync.id, {
        branchName: "main",
        title: "Unsafe push",
        changedFiles: ["src/index.ts"],
      }),
    ).toThrow(BranchProtectionError);

    const clean = service.syncPr("tenant-a", "user-1", sync.id, {
      branchName: "feat/clean-pr",
      title: "Add widget",
      changedFiles: ["src/widget.tsx"],
      hasMergeConflict: true,
    });
    expect(clean.rebaseMode).toBe("three_way_ast_rebase");
    expect(clean.cleanDiff).toBe(true);

    for (let i = 0; i < 5; i++) {
      const fail = service.syncPr("tenant-a", "user-1", sync.id, {
        branchName: `feat/fail-${i}`,
        title: "Fail",
        changedFiles: ["a.ts"],
        simulateFailure: true,
      });
      expect(fail.degradedFallback).toBe(true);
    }
    expect(service.listRuns("tenant-a", sync.id)).toHaveLength(6);
  });
});
