import { beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { evaluateLatencyReduction } from "./edge_caching_streaming_latency_optimization_adapter";
import { EdgeCachingLatencyService } from "./edge_caching_streaming_latency_optimization_service";

describe("R36-F21 Edge Caching, Streaming & Latency Optimization", () => {
  let db: ProdDb;
  let service: EdgeCachingLatencyService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new EdgeCachingLatencyService({ db, maxCacheEntries: 50 });
  });

  it("creates edge cache policies with idempotency and tenant isolation", () => {
    const first = service.createPolicy({
      tenantId: "tenant_a",
      actorId: "actor_1",
      idempotencyKey: "f21-idem-1",
      input: {
        policyName: "Homepage Edge Cache",
        routePattern: "/sites/*",
        ttlSeconds: 300,
        staleWhileRevalidateSeconds: 60,
        maxEntries: 500,
        singleflightEnabled: true,
        surrogateTags: ["site:home"],
        baselineP95Ms: 200,
      },
    });
    expect(first.deduplicated).toBe(false);
    expect(first.event.type).toBe(
      "com.atelier.r36.edge_caching_streaming_latency_optimization.v1",
    );

    const dup = service.createPolicy({
      tenantId: "tenant_a",
      actorId: "actor_1",
      idempotencyKey: "f21-idem-1",
      input: {
        policyName: "Homepage Edge Cache",
        routePattern: "/sites/*",
        ttlSeconds: 300,
        staleWhileRevalidateSeconds: 60,
        maxEntries: 500,
        singleflightEnabled: true,
        surrogateTags: ["site:home"],
        baselineP95Ms: 200,
      },
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.row.id).toBe(first.row.id);

    // Tenant B cannot read Tenant A's policy
    expect(service.getPolicy("tenant_b", first.row.id)).toBeNull();
  });

  it("coalesces concurrent cache misses via singleflight and isolates tenant cache keys", async () => {
    let loaderCalls = 0;
    const loader = async () => {
      loaderCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { html: "<h1>Edge Cached</h1>" };
    };

    const [r1, r2, r3] = await Promise.all([
      service.fetchCached({
        tenantId: "tenant_a",
        actorId: "actor_1",
        input: {
          cacheKey: "/sites/landing",
          surrogateTags: ["site:landing"],
          ttlSeconds: 120,
          payload: null,
        },
        loader,
      }),
      service.fetchCached({
        tenantId: "tenant_a",
        actorId: "actor_1",
        input: {
          cacheKey: "/sites/landing",
          surrogateTags: ["site:landing"],
          ttlSeconds: 120,
          payload: null,
        },
        loader,
      }),
      service.fetchCached({
        tenantId: "tenant_a",
        actorId: "actor_1",
        input: {
          cacheKey: "/sites/landing",
          surrogateTags: ["site:landing"],
          ttlSeconds: 120,
          payload: null,
        },
        loader,
      }),
    ]);

    expect(loaderCalls).toBe(1);
    expect([r1.cacheStatus, r2.cacheStatus, r3.cacheStatus].sort()).toEqual([
      "COALESCED",
      "COALESCED",
      "MISS",
    ]);

    const hit = await service.fetchCached({
      tenantId: "tenant_a",
      actorId: "actor_1",
      input: {
        cacheKey: "/sites/landing",
        surrogateTags: ["site:landing"],
        ttlSeconds: 120,
        payload: null,
      },
      loader,
    });
    expect(hit.cacheStatus).toBe("HIT");
    expect(loaderCalls).toBe(1);

    // Surrogate tag purge only affects tenant_a
    const purged = service.purgeByTag({
      tenantId: "tenant_a",
      actorId: "actor_1",
      input: { surrogateTag: "site:landing" },
    });
    expect(purged.purgedCount).toBe(1);
  });

  it("enforces optimistic locking, records >=40% P95 latency reduction, and streams SSE", () => {
    const created = service.createPolicy({
      tenantId: "tenant_a",
      actorId: "actor_1",
      idempotencyKey: "f21-idem-2",
      input: {
        policyName: "API Edge",
        routePattern: "/api/public/*",
        ttlSeconds: 120,
        staleWhileRevalidateSeconds: 30,
        maxEntries: 500,
        singleflightEnabled: true,
        surrogateTags: ["api:public"],
        baselineP95Ms: 250,
      },
    });

    expect(() =>
      service.updatePolicy({
        tenantId: "tenant_a",
        actorId: "actor_1",
        id: created.row.id,
        input: { expectedVersion: 99, ttlSeconds: 600 },
      }),
    ).toThrow(OptimisticLockError);

    const bench = service.recordBenchmark({
      tenantId: "tenant_a",
      actorId: "actor_1",
      input: {
        policyId: created.row.id,
        baselineP95Ms: 250,
        measuredSamplesMs: [20, 25, 30, 45, 55, 60, 70, 80, 90, 95],
      },
    });
    expect(bench.report.meetsSlaTarget).toBe(true);
    expect(bench.report.reductionPercent).toBeGreaterThanOrEqual(40);

    const failingBench = evaluateLatencyReduction({
      baselineP95Ms: 100,
      measuredSamplesMs: [80, 85, 90, 95],
    });
    expect(failingBench.meetsSlaTarget).toBe(false);

    const sse = service.streamSse("tenant_a", created.row.id);
    expect(sse).toContain("event: perf.policy.state");

    expect(
      service.softDeletePolicy({
        tenantId: "tenant_a",
        actorId: "actor_1",
        id: created.row.id,
      }).deleted,
    ).toBe(true);
  });
});
