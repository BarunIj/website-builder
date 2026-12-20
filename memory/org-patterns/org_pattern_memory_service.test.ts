import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  OrgPatternMemoryNotFoundError,
  OrgPatternMemoryValidationError,
} from "./org_pattern_memory_contracts";
import {
  OptimisticLockError,
  OrgPatternMemoryService,
} from "./org_pattern_memory_service";

function makeSvc() {
  const db = createProdSqliteDb(":memory:");
  let clock = 1_700_000_000_000;
  return new OrgPatternMemoryService(db, () => {
    clock += 10;
    return clock;
  });
}

describe("R36-F78 OrgPatternMemoryService", () => {
  it("records high-lift org patterns and calculates +30% 1-shot build pass delta", () => {
    const svc = makeSvc();
    const { record } = svc.createConfig(
      "tenant-a",
      "actor-1",
      {
        name: "Platform Memory",
        currentQuarter: "2026-Q4",
        maxAgeQuarters: 2,
        baselineBuildPassRate: 60,
      },
      "idem-f78-1",
    );
    expect(
      svc.createConfig(
        "tenant-a",
        "actor-1",
        { name: "Platform Memory" },
        "idem-f78-1",
      ).replayed,
    ).toBe(true);

    const res = svc.rememberPattern("tenant-a", "actor-1", record.id, {
      patternKey: "auth-rbac-card",
      title: "RBAC Protected Card",
      componentSnippet: "export function GuardCard() { return <section />; }",
      recordedQuarter: "2026-Q4",
      observedBuildPassRate: 94,
    });

    expect(res.buildPassDeltaPct).toBe(34);
    expect(res.meetsThirtyPctLift).toBe(true);
    expect(res.deprecated).toBe(false);
    expect(res.fewShotEligible).toBe(true);
    expect(res.synergySources.length).toBeGreaterThanOrEqual(1);
    expect(svc.listEntries("tenant-a", record.id)).toHaveLength(1);
  });

  it("deprecates stale patterns via quarterly age threshold", () => {
    const svc = makeSvc();
    const { record } = svc.createConfig("tenant-a", "actor-1", {
      name: "Quarterly Pruner",
      currentQuarter: "2026-Q4",
      maxAgeQuarters: 2,
      baselineBuildPassRate: 55,
    });
    const stale = svc.rememberPattern("tenant-a", "actor-1", record.id, {
      patternKey: "legacy-modal",
      title: "Legacy Modal",
      componentSnippet: "export const LegacyModal = () => <div />;",
      recordedQuarter: "2026-Q1",
      observedBuildPassRate: 70,
    });
    expect(stale.deprecated).toBe(true);
    expect(stale.fewShotEligible).toBe(false);
  });

  it("rejects secret-like literals in component snippets", () => {
    const svc = makeSvc();
    const { record } = svc.createConfig("tenant-a", "actor-1", {
      name: "Secret Guard",
    });
    expect(() =>
      svc.rememberPattern("tenant-a", "actor-1", record.id, {
        patternKey: "leaked-key",
        title: "Leaked Secret",
        componentSnippet: 'const apiKey = "sk-1234567890abcdefghijklmnop";',
        recordedQuarter: "2026-Q4",
        observedBuildPassRate: 80,
      }),
    ).toThrow(OrgPatternMemoryValidationError);
  });

  it("enforces tenant isolation, optimistic locking, and soft delete", () => {
    const svc = makeSvc();
    const { record } = svc.createConfig("tenant-a", "actor-1", {
      name: "Isolated Memory",
    });
    expect(() => svc.getConfig("tenant-b", record.id)).toThrow(
      OrgPatternMemoryNotFoundError,
    );
    expect(() =>
      svc.updateConfig("tenant-a", "actor-1", record.id, {
        name: "Bad Version",
        expectedVersion: 5,
      }),
    ).toThrow(OptimisticLockError);
    expect(
      svc.updateConfig("tenant-a", "actor-1", record.id, {
        name: "Renamed Memory",
        expectedVersion: 1,
      }).version,
    ).toBe(2);
    expect(svc.deleteConfig("tenant-a", "actor-1", record.id)).toBe(true);
    expect(() => svc.getConfig("tenant-a", record.id)).toThrow(
      OrgPatternMemoryNotFoundError,
    );
  });
});
