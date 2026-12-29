import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  AutoHealerNotFoundError,
  BuildAutoHealerService,
  OptimisticLockError,
} from "./build_auto_healer_service";

function createTestService() {
  let clock = 1_700_000_000_000;
  const db = createProdSqliteDb(":memory:");
  const service = new BuildAutoHealerService(db, () => {
    clock += 10;
    return clock;
  });
  return { service };
}

describe("BuildAutoHealerService (R36-F58)", () => {
  it("supports full CRUD lifecycle and idempotency key replay", () => {
    const { service } = createTestService();

    const { record: first, replayed: firstReplayed } = service.createHealer(
      "tenant-a",
      "actor-1",
      {
        name: "Primary Typecheck Healer",
        maxAttempts: 3,
        rollbackOnLoop: true,
        watchSources: ["tsc", "oxlint", "vite_hmr"],
        targetAutoFixRatePct: 92,
      },
      "idem-healer-001",
    );

    const { record: replay, replayed: secondReplayed } = service.createHealer(
      "tenant-a",
      "actor-1",
      {
        name: "Primary Typecheck Healer",
      },
      "idem-healer-001",
    );

    expect(firstReplayed).toBe(false);
    expect(secondReplayed).toBe(true);
    expect(replay.id).toBe(first.id);
    expect(first.version).toBe(1);
    expect(first.payload.name).toBe("Primary Typecheck Healer");
    expect(first.payload.maxAttempts).toBe(3);

    const fetched = service.getHealer("tenant-a", first.id);
    expect(fetched.id).toBe(first.id);

    const listed = service.listHealers("tenant-a");
    expect(listed).toHaveLength(1);

    const updated = service.updateHealer("tenant-a", "actor-2", first.id, {
      expectedVersion: 1,
      name: "Strict CI Auto-Healer",
      status: "paused",
      targetAutoFixRatePct: 95,
    });

    expect(updated.version).toBe(2);
    expect(updated.payload.name).toBe("Strict CI Auto-Healer");
    expect(updated.payload.status).toBe("paused");
    expect(updated.payload.targetAutoFixRatePct).toBe(95);
  });

  it("throws OptimisticLockError (409) on stale version updates", () => {
    const { service } = createTestService();

    const { record: created } = service.createHealer("tenant-a", "actor-1", {
      name: "Lock Test Healer",
    });

    service.updateHealer("tenant-a", "actor-1", created.id, {
      expectedVersion: 1,
      maxAttempts: 2,
    });

    expect(() =>
      service.updateHealer("tenant-a", "actor-2", created.id, {
        expectedVersion: 1,
        maxAttempts: 1,
      }),
    ).toThrow(OptimisticLockError);
  });

  it("enforces strict tenant isolation across reads, updates, and heal runs", () => {
    const { service } = createTestService();

    const { record: healerA } = service.createHealer("tenant-a", "actor-a", {
      name: "Tenant A Healer",
    });

    expect(() => service.getHealer("tenant-b", healerA.id)).toThrow(
      AutoHealerNotFoundError,
    );
    expect(service.listHealers("tenant-b")).toHaveLength(0);
    expect(() =>
      service.updateHealer("tenant-b", "actor-b", healerA.id, {
        expectedVersion: 1,
        name: "Hijacked",
      }),
    ).toThrow(AutoHealerNotFoundError);
    expect(() =>
      service.runAutoHeal("tenant-b", "actor-b", healerA.id, {
        diagnosticSource: "tsc",
        attemptNumber: 1,
        checkpointSha: "ckpt_abc123",
        diagnostics: [
          {
            filePath: "src/app.ts",
            line: 10,
            code: "TS2307",
            message: "Cannot find module './missing'",
            fixable: true,
          },
        ],
      }),
    ).toThrow(AutoHealerNotFoundError);
  });

  it("generates surgical patches and achieves >92% auto-fix rate across TS, lint, and HMR errors", () => {
    const { service } = createTestService();

    const { record: healer } = service.createHealer("tenant-a", "actor-1", {
      name: "Surgical Healer",
      targetAutoFixRatePct: 92,
    });

    const diagnostics = [
      {
        filePath: "src/index.ts",
        line: 1,
        code: "TS2307",
        message: "Cannot find module './utils/format'",
        fixable: true,
      },
      {
        filePath: "src/header.tsx",
        line: 3,
        code: "TS6133",
        message: "'unusedIcon' is declared but its value is never read.",
        fixable: true,
      },
      ...Array.from({ length: 11 }, (_, idx) => ({
        filePath: `src/components/Card${idx}.tsx`,
        line: idx + 5,
        code: idx % 2 === 0 ? "TS2307" : "TS6133",
        message: `Diagnostic #${idx}`,
        fixable: true,
      })),
    ];

    const result = service.runAutoHeal("tenant-a", "actor-1", healer.id, {
      diagnosticSource: "tsc",
      attemptNumber: 1,
      checkpointSha: "ckpt_green_01",
      diagnostics,
    });

    expect(result.errorsDetected).toBe(13);
    expect(result.errorsFixed).toBe(13);
    expect(result.unfixableCount).toBe(0);
    expect(result.autoFixRatePct).toBe(100);
    expect(result.meetsTargetRate).toBe(true);
    expect(result.rolledBack).toBe(false);
    expect(result.rollbackTarget).toBeNull();
    expect(result.healSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.patches[0].strategy).toBe("relative_import_rewrite");
    expect(result.patches[1].strategy).toBe("remove_unused_import");

    const hmrResult = service.runAutoHeal("tenant-a", "actor-1", healer.id, {
      diagnosticSource: "vite_hmr",
      attemptNumber: 1,
      checkpointSha: "ckpt_hmr_01",
      diagnostics: [
        {
          filePath: "src/routes/Home.tsx",
          line: 42,
          code: "HMR_EXPORT_MISMATCH",
          message: "Incompatible export invalidated Fast Refresh boundary",
          fixable: true,
        },
      ],
    });

    expect(hmrResult.patches[0].strategy).toBe("named_export_fix");
    expect(hmrResult.autoFixRatePct).toBe(100);
  });

  it("triggers automatic rollback guard when attemptNumber exceeds maxAttempts (>3)", () => {
    const { service } = createTestService();

    const { record: healer } = service.createHealer("tenant-a", "actor-1", {
      name: "Loop Guard Healer",
      maxAttempts: 3,
      rollbackOnLoop: true,
    });

    const result = service.runAutoHeal("tenant-a", "actor-1", healer.id, {
      diagnosticSource: "oxlint",
      attemptNumber: 4,
      checkpointSha: "ckpt_safe_999",
      diagnostics: [
        {
          filePath: "src/loop.ts",
          line: 12,
          code: "OX001",
          message: "Recurring lint error after 3 attempts",
          fixable: true,
        },
      ],
    });

    expect(result.rolledBack).toBe(true);
    expect(result.rollbackTarget).toBe("ckpt_safe_999");
    expect(result.errorsFixed).toBe(0);
    expect(result.unfixableCount).toBe(1);
    expect(result.autoFixRatePct).toBe(0);
    expect(result.meetsTargetRate).toBe(false);
    expect(result.patches).toHaveLength(0);
    expect(result.healSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("handles mixed fixable and unfixable diagnostics accurately", () => {
    const { service } = createTestService();

    const { record: healer } = service.createHealer("tenant-a", "actor-1", {
      name: "Partial Heal Healer",
      targetAutoFixRatePct: 92,
    });

    const result = service.runAutoHeal("tenant-a", "actor-1", healer.id, {
      diagnosticSource: "oxlint",
      attemptNumber: 2,
      checkpointSha: "ckpt_partial",
      diagnostics: [
        {
          filePath: "src/a.ts",
          line: 2,
          code: "TS2307",
          message: "Cannot find module './a'",
          fixable: true,
        },
        {
          filePath: "src/b.ts",
          line: 8,
          code: "TS6133",
          message: "Unused import",
          fixable: true,
        },
        {
          filePath: "src/c.ts",
          line: 20,
          code: "OX999",
          message: "Complex architectural violation requiring manual review",
          fixable: false,
        },
      ],
    });

    expect(result.errorsDetected).toBe(3);
    expect(result.errorsFixed).toBe(2);
    expect(result.unfixableCount).toBe(1);
    expect(result.autoFixRatePct).toBe(67);
    expect(result.meetsTargetRate).toBe(false);
    expect(result.rolledBack).toBe(false);
    expect(result.patches).toHaveLength(2);
  });

  it("lists persisted heal runs and excludes soft-deleted healers", () => {
    const { service } = createTestService();

    const { record: healer } = service.createHealer("tenant-a", "actor-1", {
      name: "Ledger Healer",
    });

    service.runAutoHeal("tenant-a", "actor-1", healer.id, {
      diagnosticSource: "tsc",
      attemptNumber: 1,
      checkpointSha: "ckpt_1",
      diagnostics: [
        {
          filePath: "src/one.ts",
          line: 4,
          code: "TS2307",
          message: "Missing module",
          fixable: true,
        },
      ],
    });

    service.runAutoHeal("tenant-a", "actor-1", healer.id, {
      diagnosticSource: "vite_hmr",
      attemptNumber: 4,
      checkpointSha: "ckpt_2",
      diagnostics: [
        {
          filePath: "src/two.tsx",
          line: 9,
          code: "HMR_LOOP",
          message: "Loop detected",
          fixable: true,
        },
      ],
    });

    const runs = service.listHealRuns("tenant-a", healer.id, 10);
    expect(runs).toHaveLength(2);
    expect(runs.some((r) => Boolean(r.rolledBack))).toBe(true);
    expect(runs.some((r) => r.errorsFixed === 1)).toBe(true);

    service.deleteHealer("tenant-a", "actor-1", healer.id);

    expect(service.listHealers("tenant-a")).toHaveLength(0);
    expect(() => service.getHealer("tenant-a", healer.id)).toThrow(
      AutoHealerNotFoundError,
    );
  });
});
