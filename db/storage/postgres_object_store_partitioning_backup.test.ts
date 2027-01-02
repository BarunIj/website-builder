import { describe, it, expect } from "vitest";
import { websiteBuilderStoragePartitionCatalogF17 } from "../../src/db/prod_schema";
import {
  createProdSqliteDb,
  DrizzleBackupSnapshotRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  F17_CONTRACT,
  buildBackupManifest,
  computeTenantShard,
  formatTimeBucket,
  generatePartitionDdl,
  verifyBackupManifest,
} from "./postgres_object_store_partitioning_backup_adapter";
import { PostgresObjectStorePartitioningBackupService } from "./postgres_object_store_partitioning_backup_service";

function makeService() {
  const db = createProdSqliteDb(":memory:");
  const repo = new DrizzleFeatureStateRepository(
    db,
    websiteBuilderStoragePartitionCatalogF17,
  );
  const usageLedger = new DrizzleUsageLedgerRepository(db);
  const backupSnapshots = new DrizzleBackupSnapshotRepository(db);
  const breaker = new TenantCircuitBreaker();
  const service = new PostgresObjectStorePartitioningBackupService(
    repo,
    usageLedger,
    { backupSnapshots, breaker },
  );
  return { service, repo, usageLedger, backupSnapshots, breaker };
}

describe("R36-F17 Postgres/Object-Store Partitioning & Backup", () => {
  it("routes tenant shards deterministically with SHA-256 and generates time-bucket DDL", () => {
    const shardA = computeTenantShard("tenant-alpha", 16);
    const shardB = computeTenantShard("tenant-alpha", 16);
    expect(shardA).toBe(shardB);
    expect(shardA).toBeGreaterThanOrEqual(0);
    expect(shardA).toBeLessThan(16);

    const monthly = formatTimeBucket("2026-12-19T08:30:00Z", "monthly");
    expect(monthly.bucketKey).toBe("2026_12");
    expect(monthly.rangeStart).toBe("2026-12-01");
    expect(monthly.rangeEnd).toBe("2027-01-01");

    const daily = formatTimeBucket("2026-12-19T08:30:00Z", "daily");
    expect(daily.rangeStart).toBe("2026-12-19");
    expect(daily.rangeEnd).toBe("2026-12-20");

    const weekly = formatTimeBucket("2026-12-19T08:30:00Z", "weekly");
    expect(weekly.rangeStart).toBe("2026-12-14");
    expect(weekly.rangeEnd).toBe("2026-12-21");

    const ddl = generatePartitionDdl({
      tableName: "site_events",
      partitionName: `site_events_p_${monthly.bucketKey}_s${String(shardA).padStart(3, "0")}`,
      shardIndex: shardA,
      shardCount: 16,
      rangeStart: monthly.rangeStart,
      rangeEnd: monthly.rangeEnd,
      granularity: "monthly",
    });
    expect(ddl).toContain(F17_CONTRACT);
    expect(ddl).toContain("PARTITION BY HASH (tenant_id)");
    expect(ddl).toContain(`MODULUS 16, REMAINDER ${shardA}`);
  });

  it("labels estimates as planned and detects SHA-256 manifest tampering", () => {
    const { service } = makeService();
    const res = service.create({
      tenantId: "tenant-1",
      actorId: "actor-1",
      idempotencyKey: "idem-snap-1",
      input: {
        tableName: "page_revisions",
        shardCount: 16,
        rangeGranularity: "monthly",
        timestampIso: "2026-12-19T12:00:00Z",
        retentionDays: 90,
        objectStoreBucket: "s3://wb-prod-backups",
        rowCountEstimate: 25000,
        sizeBytesEstimate: 4194304,
      },
    });

    expect(res.degraded).toBe(false);
    expect(res.deduplicated).toBe(false);
    expect(res.snapshot).not.toBeNull();
    expect(res.snapshot?.status).toBe("planned");
    expect(res.row.status).toBe("planned");
    expect(res.snapshot?.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(res.event.type).toBe(
      "com.atelier.r36.postgres_object_store_partitioning_backup.v1",
    );

    const { manifest, manifestSha256 } = buildBackupManifest({
      tenantId: "tenant-1",
      tableName: "page_revisions",
      partitionName: res.snapshot!.partitionName,
      shardIndex: res.snapshot!.shardIndex,
      bucketRange: res.snapshot!.bucketRange,
      storageUri: res.snapshot!.storageUri,
      rowCount: 25000,
      sizeBytes: 4194304,
      createdAtIso: "2026-12-19T12:00:00.000Z",
    });
    expect(verifyBackupManifest(manifest, manifestSha256)).toBe(true);
    expect(
      verifyBackupManifest({ ...manifest, rowCount: 25001 }, manifestSha256),
    ).toBe(false);
  });

  it("isolates snapshots and catalog entries across tenants", () => {
    const { service } = makeService();
    const createdA = service.create({
      tenantId: "tenant-a",
      actorId: "actor-a",
      idempotencyKey: "idem-iso-a",
      input: {
        tableName: "tenant_assets",
        timestampIso: "2026-12-19T00:00:00Z",
      },
    });
    service.create({
      tenantId: "tenant-b",
      actorId: "actor-b",
      idempotencyKey: "idem-iso-b",
      input: {
        tableName: "tenant_assets",
        timestampIso: "2026-12-19T00:00:00Z",
      },
    });

    const snapsA = service.listSnapshots("tenant-a");
    const snapsB = service.listSnapshots("tenant-b");
    expect(snapsA.length).toBe(1);
    expect(snapsB.length).toBe(1);
    expect(snapsA[0]?.tenantId).toBe("tenant-a");
    expect(snapsB[0]?.tenantId).toBe("tenant-b");
    expect(service.getById("tenant-b", createdA.row.id)).toBeNull();
    expect(service.findOwnerTenantById(createdA.row.id)).toBe("tenant-a");
  });

  it("throws OptimisticLockError on stale expectedVersion update", () => {
    const { service } = makeService();
    const created = service.create({
      tenantId: "tenant-lock",
      actorId: "actor-lock",
      idempotencyKey: "idem-lock-1",
      input: {
        tableName: "site_analytics",
        timestampIso: "2026-12-19T00:00:00Z",
        retentionDays: 60,
      },
    });

    const updated = service.update({
      tenantId: "tenant-lock",
      actorId: "actor-lock",
      id: created.row.id,
      input: {
        expectedVersion: created.row.version,
        retentionDays: 120,
        status: "archiving",
      },
    });
    expect(updated.row.version).toBe(created.row.version + 1);

    expect(() =>
      service.update({
        tenantId: "tenant-lock",
        actorId: "actor-lock",
        id: created.row.id,
        input: {
          expectedVersion: created.row.version,
          retentionDays: 180,
        },
      }),
    ).toThrow(OptimisticLockError);
  });

  it("handles degraded fallback and emits formatted SSE stream", () => {
    const { service } = makeService();
    const created = service.create({
      tenantId: "tenant-deg",
      actorId: "actor-deg",
      idempotencyKey: "idem-deg-1",
      input: {
        tableName: "publish_logs",
        timestampIso: "2026-12-19T00:00:00Z",
        simulateDegraded: true,
      },
    });

    expect(created.degraded).toBe(true);
    expect(created.snapshot).toBeNull();
    expect(created.row.status).toBe("degraded_fallback");

    const sse = service.streamSse("tenant-deg", created.row.id);
    expect(sse).toContain(`id: ${created.row.id}`);
    expect(sse).toContain(
      "event: com.atelier.r36.postgres_object_store_partitioning_backup.v1",
    );
    expect(sse).toContain("degraded_fallback");
  });

  it("routes 500 partition lookups with P95 latency under 90ms", () => {
    const { service } = makeService();
    const latencies = Array.from({ length: 500 }, (_, i) => {
      const routed = service.routePartition({
        tenantId: `tenant-bench-${i}`,
        actorId: "bench-actor",
        input: {
          tableName: "site_events",
          tenantKey: `tenant-bench-${i}`,
          shardCount: 32,
          rangeGranularity:
            i % 3 === 0 ? "daily" : i % 3 === 1 ? "weekly" : "monthly",
          timestampIso: "2026-12-19T12:00:00Z",
        },
      });
      expect(routed.contract).toBe(F17_CONTRACT);
      expect(routed.shardIndex).toBeGreaterThanOrEqual(0);
      expect(routed.shardIndex).toBeLessThan(32);
      return routed.latencyMs;
    });

    latencies.sort((a, b) => a - b);
    const p95Index = Math.floor(latencies.length * 0.95);
    const p95LatencyMs = latencies[p95Index] ?? 0;
    expect(p95LatencyMs).toBeLessThan(90);
  });
});
