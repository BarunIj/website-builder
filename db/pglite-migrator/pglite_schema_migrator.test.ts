import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  DesignerNotFoundError,
  OptimisticLockError,
  PgliteSchemaMigratorService,
} from "./pglite_schema_migrator_service";

function createTestService() {
  const db = createProdSqliteDb(":memory:");
  let tick = 1_700_000_000_000;
  const service = new PgliteSchemaMigratorService(db, () => {
    tick += 10;
    return tick;
  });
  return { service };
}

describe("PgliteSchemaMigratorService (R36-F49)", () => {
  it("supports full CRUD lifecycle for schema designers", () => {
    const { service } = createTestService();

    const { record, replayed } = service.createDesigner("tenant-a", "user-1", {
      name: "Core App Schema",
      ormDialect: "drizzle",
    });
    expect(replayed).toBe(false);
    expect(record.version).toBe(1);
    expect(record.payload.name).toBe("Core App Schema");
    expect(record.payload.blockDestructiveDrops).toBe(true);
    expect(record.payload.autoPreMigrateDump).toBe(true);

    const fetched = service.getDesigner("tenant-a", record.id);
    expect(fetched?.id).toBe(record.id);

    const updated = service.updateDesigner("tenant-a", "user-1", record.id, {
      name: "Core App Schema v2",
      status: "paused",
      expectedVersion: 1,
    });
    expect(updated.version).toBe(2);
    expect(updated.payload.name).toBe("Core App Schema v2");
    expect(updated.payload.status).toBe("paused");

    expect(service.listDesigners("tenant-a")).toHaveLength(1);

    service.softDeleteDesigner("tenant-a", "user-1", record.id);
    expect(service.getDesigner("tenant-a", record.id)).toBeNull();
    expect(service.listDesigners("tenant-a")).toHaveLength(0);
  });

  it("enforces strict tenant isolation", () => {
    const { service } = createTestService();

    const { record } = service.createDesigner("tenant-a", "user-a", {
      name: "Tenant A DB",
    });

    expect(service.getDesigner("tenant-b", record.id)).toBeNull();
    expect(service.listDesigners("tenant-b")).toHaveLength(0);
    expect(() =>
      service.updateDesigner("tenant-b", "user-b", record.id, {
        name: "Hijack",
        expectedVersion: 1,
      }),
    ).toThrow(DesignerNotFoundError);
  });

  it("replays idempotent createDesigner calls", () => {
    const { service } = createTestService();

    const first = service.createDesigner(
      "tenant-a",
      "user-1",
      { name: "Billing Schema", ormDialect: "prisma" },
      "idem-create-1",
    );
    const second = service.createDesigner(
      "tenant-a",
      "user-1",
      { name: "Billing Schema", ormDialect: "prisma" },
      "idem-create-1",
    );

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(service.listDesigners("tenant-a")).toHaveLength(1);
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const { service } = createTestService();

    const { record } = service.createDesigner("tenant-a", "user-1", {
      name: "Analytics Schema",
    });
    service.updateDesigner("tenant-a", "user-1", record.id, {
      name: "Analytics Schema v2",
      expectedVersion: 1,
    });

    expect(() =>
      service.updateDesigner("tenant-a", "user-1", record.id, {
        name: "Conflicting Write",
        expectedVersion: 1,
      }),
    ).toThrow(OptimisticLockError);
  });

  it("applies safe additive migration with deterministic SHA-256 pre-migrate backup dump", () => {
    const { service } = createTestService();

    const { record } = service.createDesigner("tenant-a", "user-1", {
      name: "Users DB",
    });

    const res = service.applyMigration(
      "tenant-a",
      "user-1",
      {
        designerId: record.id,
        migrationName: "001_add_users_table",
        proposedSql:
          "CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL);",
        currentSchemaSnapshot: "CREATE TABLE meta (k TEXT PRIMARY KEY);",
      },
      "idem-mig-1",
    );

    expect(res.applied).toBe(true);
    expect(res.destructiveBlocked).toBe(false);
    expect(res.destructiveFindings).toHaveLength(0);
    expect(res.backupDumpSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(res.migration.sqlSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(res.replayed).toBe(false);

    const replay = service.applyMigration(
      "tenant-a",
      "user-1",
      {
        designerId: record.id,
        migrationName: "001_add_users_table",
        proposedSql:
          "CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL);",
        currentSchemaSnapshot: "CREATE TABLE meta (k TEXT PRIMARY KEY);",
      },
      "idem-mig-1",
    );
    expect(replay.replayed).toBe(true);
    expect(replay.backupDumpSha256).toBe(res.backupDumpSha256);

    const history = service.listMigrations("tenant-a", record.id);
    expect(history).toHaveLength(1);
    expect(history[0]?.applied).toBe(1);
  });

  it("blocks destructive DROP TABLE migration when blockDestructiveDrops is true", () => {
    const { service } = createTestService();

    const { record } = service.createDesigner("tenant-a", "user-1", {
      name: "Orders DB",
      blockDestructiveDrops: true,
    });

    const res = service.applyMigration("tenant-a", "user-1", {
      designerId: record.id,
      migrationName: "002_drop_orders",
      proposedSql: "drop table orders;",
    });

    expect(res.applied).toBe(false);
    expect(res.destructiveBlocked).toBe(true);
    expect(res.destructiveFindings).toContain("DROP TABLE detected");
    expect(res.backupDumpSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(res.migration.destructiveBlocked).toBe(1);
    expect(res.migration.applied).toBe(0);
  });

  it("blocks DROP COLUMN, TRUNCATE, and unqualified DELETE FROM statements", () => {
    const { service } = createTestService();

    const { record } = service.createDesigner("tenant-a", "user-1", {
      name: "Inventory DB",
    });

    const res = service.applyMigration("tenant-a", "user-1", {
      designerId: record.id,
      migrationName: "003_multi_destructive",
      proposedSql: [
        "ALTER TABLE items DROP COLUMN legacy_sku;",
        "TRUNCATE TABLE sessions;",
        "DELETE FROM temp_logs;",
      ].join("\n"),
    });

    expect(res.applied).toBe(false);
    expect(res.destructiveBlocked).toBe(true);
    expect(res.destructiveFindings).toEqual([
      "DROP COLUMN detected",
      "TRUNCATE detected",
      "DELETE FROM without WHERE detected",
    ]);
  });

  it("supports dryRun mode without marking migration as applied", () => {
    const { service } = createTestService();

    const { record } = service.createDesigner("tenant-a", "user-1", {
      name: "DryRun DB",
    });

    const res = service.applyMigration("tenant-a", "user-1", {
      designerId: record.id,
      migrationName: "004_add_index",
      proposedSql: "CREATE INDEX idx_users_email ON users (email);",
      dryRun: true,
    });

    expect(res.applied).toBe(false);
    expect(res.destructiveBlocked).toBe(false);
    expect(res.migration.applied).toBe(0);
    expect(
      service.getDesigner("tenant-a", record.id)?.payload
        .appliedMigrationsCount,
    ).toBe(0);
  });

  it("throws DesignerNotFoundError for missing designer on update, delete, and applyMigration", () => {
    const { service } = createTestService();

    expect(() =>
      service.updateDesigner("tenant-a", "user-1", "missing-id", {
        name: "Nope",
        expectedVersion: 1,
      }),
    ).toThrow(DesignerNotFoundError);

    expect(() =>
      service.softDeleteDesigner("tenant-a", "user-1", "missing-id"),
    ).toThrow(DesignerNotFoundError);

    expect(() =>
      service.applyMigration("tenant-a", "user-1", {
        designerId: "missing-id",
        migrationName: "001_noop",
        proposedSql: "SELECT 1;",
      }),
    ).toThrow(DesignerNotFoundError);
  });
});
