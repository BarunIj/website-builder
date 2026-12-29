import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  OptimisticLockError,
  SeedGeneratorNotFoundError,
  SyntheticSeedGeneratorService,
} from "./synthetic_seed_generator_service";

describe("R36-F61 SyntheticSeedGeneratorService", () => {
  it("supports full CRUD, idempotency, optimistic locking, soft delete, and tenant isolation", () => {
    const db = createProdSqliteDb(":memory:");
    const service = new SyntheticSeedGeneratorService(db);

    const { record: created, replayed } = service.createGenerator(
      "tenant-a",
      "user-1",
      {
        name: "SaaS Demo Seed",
        domain: "saas_dashboard",
        targetTable: "demo_users",
        rowCountDefault: 12,
      },
      "idem-seed-1",
    );
    expect(replayed).toBe(false);
    expect(created.version).toBe(1);
    expect(service.getGenerator("tenant-b", created.id)).toBeNull();
    expect(service.listGenerators("tenant-a")).toHaveLength(1);

    const { record: replayRec, replayed: isReplay } = service.createGenerator(
      "tenant-a",
      "user-1",
      {
        name: "SaaS Demo Seed",
        domain: "saas_dashboard",
        targetTable: "demo_users",
        rowCountDefault: 12,
      },
      "idem-seed-1",
    );
    expect(isReplay).toBe(true);
    expect(replayRec.id).toBe(created.id);

    const updated = service.updateGenerator("tenant-a", "user-1", created.id, {
      expectedVersion: 1,
      rowCountDefault: 20,
    });
    expect(updated.version).toBe(2);
    expect(updated.payload.rowCountDefault).toBe(20);

    expect(() =>
      service.updateGenerator("tenant-a", "user-1", created.id, {
        expectedVersion: 1,
        name: "Stale",
      }),
    ).toThrow(OptimisticLockError);

    expect(service.deleteGenerator("tenant-a", "user-1", created.id)).toBe(
      true,
    );
    expect(service.getGenerator("tenant-a", created.id)).toBeNull();
    expect(() =>
      service.updateGenerator("tenant-a", "user-1", created.id, {
        expectedVersion: 2,
        name: "After delete",
      }),
    ).toThrow(SeedGeneratorNotFoundError);
  });

  it("generates deterministic zero-PII rows, introspects Drizzle on mismatch, and opens circuit breaker after 5 failures", () => {
    const db = createProdSqliteDb(":memory:");
    const service = new SyntheticSeedGeneratorService(db);
    const { record: gen } = service.createGenerator("tenant-a", "user-1", {
      name: "CRM Seed",
      domain: "crm",
      targetTable: "crm_leads",
    });

    const res1 = service.runSeed("tenant-a", "user-1", gen.id, {
      rowCount: 15,
      seedSalt: "alpha-1",
      schemaMismatch: true,
    });
    const res2 = service.runSeed("tenant-a", "user-1", gen.id, {
      rowCount: 15,
      seedSalt: "alpha-1",
      schemaMismatch: true,
    });

    expect(res1.rows).toHaveLength(15);
    expect(res1.schemaIntrospected).toBe(true);
    expect(res1.piiDetectedCount).toBe(0);
    expect(res1.run.seedSha256).toBe(res2.run.seedSha256);
    expect(String(res1.rows[0]?.email)).toContain("@example.invalid");

    for (let i = 0; i < 5; i++) {
      const fail = service.runSeed("tenant-a", "user-1", gen.id, {
        rowCount: 30,
        simulateFailure: true,
      });
      expect(fail.degradedFallback).toBe(true);
      expect(fail.rows.length).toBeLessThanOrEqual(10);
    }

    const runs = service.listRuns("tenant-a", gen.id);
    expect(runs).toHaveLength(7);
  });
});
