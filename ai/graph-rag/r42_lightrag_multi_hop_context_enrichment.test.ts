import { beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  R36_F28_CLOUDEVENT_TYPE,
  R36_F28_CONTRACT_ID,
  R36_F28_CONTRACT_VERSION,
} from "./r42_lightrag_multi_hop_context_enrichment_schema";
import { R42LightRagGraphService } from "./r42_lightrag_multi_hop_context_enrichment_service";

describe("R36-F28 R42 LightRAG Multi-Hop Context Enrichment", () => {
  let db: ProdDb;
  let service: R42LightRagGraphService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new R42LightRagGraphService({ db });
  });

  it("supports index CRUD lifecycle and idempotency key deduplication", () => {
    const first = service.createIndex({
      tenantId: "tenant-alpha",
      idempotencyKey: "idem-idx-001",
      input: {
        indexName: "Atelier Knowledge Graph",
        domainNamespace: "commerce.docs",
        maxHops: 3,
        decayFactor: 0.7,
      },
    });
    expect(first.deduplicated).toBe(false);
    expect(first.index.version).toBe(1);
    expect(first.index.status).toBe("active");

    const duplicate = service.createIndex({
      tenantId: "tenant-alpha",
      idempotencyKey: "idem-idx-001",
      input: {
        indexName: "Atelier Knowledge Graph",
        domainNamespace: "commerce.docs",
      },
    });
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.index.id).toBe(first.index.id);

    const fetched = service.getIndex("tenant-alpha", first.index.id);
    expect(fetched?.payload.maxHops).toBe(3);
    expect(service.listIndexes("tenant-alpha")).toHaveLength(1);

    const updated = service.updateIndex({
      tenantId: "tenant-alpha",
      id: first.index.id,
      input: { expectedVersion: 1, status: "paused", maxHops: 2 },
    });
    expect(updated?.version).toBe(2);
    expect(updated?.status).toBe("paused");
    expect(updated?.payload.maxHops).toBe(2);

    const deleted = service.softDeleteIndex({
      tenantId: "tenant-alpha",
      id: first.index.id,
    });
    expect(deleted).toEqual({ deleted: true });
    expect(service.getIndex("tenant-alpha", first.index.id)).toBeNull();
    expect(service.listIndexes("tenant-alpha")).toHaveLength(0);
  });

  it("performs 2-hop multi-hop graph enrichment with hop-decay ranking", () => {
    const { index } = service.createIndex({
      tenantId: "tenant-alpha",
      idempotencyKey: "idem-rank-001",
      input: {
        indexName: "Ranking Graph",
        domainNamespace: "product",
        maxHops: 2,
        decayFactor: 0.7,
      },
    });

    const ingested = service.ingestTriples({
      tenantId: "tenant-alpha",
      indexId: index.id,
      input: {
        edges: [
          {
            sourceEntity: "Checkout",
            relation: "depends_on",
            targetEntity: "Payments",
            weight: 1.0,
          },
          {
            sourceEntity: "Payments",
            relation: "uses",
            targetEntity: "StripeWebhook",
            weight: 1.0,
          },
          {
            sourceEntity: "StripeWebhook",
            relation: "updates",
            targetEntity: "OrderLedger",
            weight: 1.0,
          },
        ],
      },
    });

    expect(ingested.ingestedCount).toBe(3);
    expect(ingested.event.type).toBe(R36_F28_CLOUDEVENT_TYPE);

    const result = service.queryMultiHop({
      tenantId: "tenant-alpha",
      indexId: index.id,
      input: {
        seedEntities: ["Checkout"],
        maxHops: 2,
        topK: 10,
      },
    });

    expect(result.contractId).toBe(R36_F28_CONTRACT_ID);
    expect(result.contractVersion).toBe(R36_F28_CONTRACT_VERSION);
    expect(result.withinSlo200Ms).toBe(true);
    expect(result.queryDigestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.rankedEntities.map((entry) => entry.entity)).toEqual([
      "Payments",
      "StripeWebhook",
    ]);
    expect(result.rankedEntities[0]?.minHop).toBe(1);
    expect(result.rankedEntities[0]?.score).toBeCloseTo(1.0, 5);
    expect(result.rankedEntities[1]?.minHop).toBe(2);
    expect(result.rankedEntities[1]?.score).toBeCloseTo(0.7, 5);
    expect(result.rankedEntities[1]?.paths).toEqual([
      ["Checkout", "Payments", "StripeWebhook"],
    ]);
  });

  it("handles cyclic graphs and self-loops without infinite loops", () => {
    service.ingestTriples({
      tenantId: "tenant-cycle",
      input: {
        edges: [
          { sourceEntity: "A", relation: "next", targetEntity: "B", weight: 1 },
          { sourceEntity: "B", relation: "next", targetEntity: "C", weight: 1 },
          { sourceEntity: "C", relation: "next", targetEntity: "A", weight: 1 },
          { sourceEntity: "B", relation: "self", targetEntity: "B", weight: 2 },
        ],
      },
    });

    const result = service.queryMultiHop({
      tenantId: "tenant-cycle",
      input: {
        seedEntities: ["A"],
        maxHops: 4,
        topK: 10,
      },
    });

    const entities = result.rankedEntities.map((item) => item.entity).sort();
    expect(entities).toEqual(["B", "C"]);
    expect(result.withinSlo200Ms).toBe(true);
  });

  it("enforces strict cross-tenant edge isolation", () => {
    service.ingestTriples({
      tenantId: "tenant-one",
      input: {
        edges: [
          {
            sourceEntity: "SecretNode",
            relation: "links_to",
            targetEntity: "PrivateAsset",
            weight: 1.5,
          },
        ],
      },
    });

    service.ingestTriples({
      tenantId: "tenant-two",
      input: {
        edges: [
          {
            sourceEntity: "PublicNode",
            relation: "links_to",
            targetEntity: "PublicAsset",
            weight: 1.0,
          },
        ],
      },
    });

    expect(service.listEdges("tenant-one")).toHaveLength(1);
    expect(service.listEdges("tenant-two")).toHaveLength(1);

    const tenantTwoQuery = service.queryMultiHop({
      tenantId: "tenant-two",
      input: {
        seedEntities: ["SecretNode"],
        maxHops: 2,
        topK: 10,
      },
    });
    expect(tenantTwoQuery.rankedEntities).toHaveLength(0);
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const { index } = service.createIndex({
      tenantId: "tenant-lock",
      idempotencyKey: "idem-lock-001",
      input: {
        indexName: "Lock Graph",
        domainNamespace: "governance",
      },
    });

    service.updateIndex({
      tenantId: "tenant-lock",
      id: index.id,
      input: { expectedVersion: 1, maxHops: 3 },
    });

    let caught: unknown;
    try {
      service.updateIndex({
        tenantId: "tenant-lock",
        id: index.id,
        input: { expectedVersion: 1, maxHops: 4 },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(OptimisticLockError);
    expect((caught as OptimisticLockError).code).toBe("VERSION_CONFLICT");
    expect((caught as OptimisticLockError).expectedVersion).toBe(1);
    expect((caught as OptimisticLockError).actualVersion).toBe(2);
  });

  it("streams properly formatted SSE events for an index", () => {
    const { index } = service.createIndex({
      tenantId: "tenant-sse",
      idempotencyKey: "idem-sse-001",
      input: {
        indexName: "SSE Graph",
        domainNamespace: "realtime",
      },
    });

    service.ingestTriples({
      tenantId: "tenant-sse",
      indexId: index.id,
      input: {
        edges: [
          {
            sourceEntity: "NodeA",
            relation: "references",
            targetEntity: "NodeB",
          },
        ],
      },
    });

    const sse = service.streamSse("tenant-sse", index.id);
    expect(sse).toContain("event: graph.index.snapshot");
    expect(sse).toContain("event: graph.edges.summary");
    expect(sse).toContain("event: done");
    expect(sse).toContain(index.id);
    expect(sse).toContain(R36_F28_CONTRACT_VERSION);
    expect(sse).toContain(R36_F28_CLOUDEVENT_TYPE);

    const missingSse = service.streamSse("tenant-other", index.id);
    expect(missingSse).toContain("event: error");
    expect(missingSse).toContain("NOT_FOUND");
  });
});
