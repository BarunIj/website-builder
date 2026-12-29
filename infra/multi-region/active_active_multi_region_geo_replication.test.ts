import { beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { MultiRegionGeoReplicationService } from "./active_active_multi_region_geo_replication_service";

describe("R36-F36 Active-Active Multi-Region Geo-Replication", () => {
  let db: ProdDb;
  let service: MultiRegionGeoReplicationService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new MultiRegionGeoReplicationService({ db });
  });

  it("creates, deduplicates, and replicates writes within < 80ms TTFB SLA", () => {
    const first = service.createShard("tenant_alpha", "actor_1", "idem-f36-1", {
      shardKey: "proj-global",
      homeRegion: "us-east-1",
      replicaRegions: ["eu-central-1", "ap-south-1"],
      replicationMode: "active-active",
      targetTtfbMs: 80,
    });
    expect(first.deduplicated).toBe(false);

    const dup = service.createShard("tenant_alpha", "actor_1", "idem-f36-1", {
      shardKey: "proj-global",
      homeRegion: "us-east-1",
      replicaRegions: ["eu-central-1", "ap-south-1"],
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.row.id).toBe(first.row.id);

    const rep = service.replicateWrite("tenant_alpha", "actor_1", {
      shardId: first.row.id,
      sourceRegion: "ap-south-1",
      payload: { doc: "home.tsx", rev: 4 },
    });
    expect(rep?.route.selectedRegion).toBe("ap-south-1");
    expect(rep?.withinSla).toBe(true);
    expect(rep?.replicated).toHaveLength(3);
  });

  it("fails over cleanly when nearest region experiences an outage", () => {
    const created = service.createShard(
      "tenant_alpha",
      "actor_1",
      "idem-f36-fo",
      {
        shardKey: "proj-failover",
        homeRegion: "us-east-1",
        replicaRegions: ["eu-central-1", "ap-south-1"],
      },
    );

    const rep = service.replicateWrite("tenant_alpha", "actor_1", {
      shardId: created.row.id,
      sourceRegion: "ap-south-1",
      simulateRegionOutage: "ap-south-1",
      payload: { doc: "pricing.tsx" },
    });
    expect(rep?.route.failoverUsed).toBe(true);
    expect(rep?.route.selectedRegion).toBe("eu-central-1");
    const deferred = rep?.replicated.find(
      (r) => r.targetRegion === "ap-south-1",
    );
    expect(deferred?.status).toBe("deferred_outage");
  });

  it("enforces optimistic locking and cross-tenant isolation", () => {
    const created = service.createShard(
      "tenant_alpha",
      "actor_1",
      "idem-f36-iso",
      {
        shardKey: "proj-iso",
        homeRegion: "us-east-1",
        replicaRegions: ["us-west-2"],
      },
    );

    expect(service.getShard("tenant_beta", created.row.id)).toBeNull();
    expect(
      service.listReplicationEvents("tenant_beta", created.row.id),
    ).toHaveLength(0);

    const updated = service.updateShard(
      "tenant_alpha",
      "actor_1",
      created.row.id,
      {
        expectedVersion: 1,
        status: "draining",
      },
    );
    expect(updated?.version).toBe(2);

    expect(() =>
      service.updateShard("tenant_alpha", "actor_1", created.row.id, {
        expectedVersion: 1,
        status: "paused",
      }),
    ).toThrow(OptimisticLockError);
  });
});
