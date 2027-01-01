import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../../src/db/prod_schema";
import {
  createProdSqliteDb,
  DrizzleFeatureStateRepository,
  DrizzleRebacStoreRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  sha256Checksum,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import { DefaultR22RebacAdapter } from "./r22_authzed_rebac_tenant_isolation_adapter";
import {
  F09_EVENT_TYPE,
  R22AuthzedRebacTenantIsolationService,
  type R22RebacPersistedPayload,
} from "./r22_authzed_rebac_tenant_isolation_service";

function parsePayload(payloadJson: string): R22RebacPersistedPayload {
  return JSON.parse(payloadJson) as R22RebacPersistedPayload;
}

describe("R36-F09 R22AuthzedRebacTenantIsolationService (100% production depth)", () => {
  let db: ProdDb;
  let featureRepo: DrizzleFeatureStateRepository;
  let usageLedger: DrizzleUsageLedgerRepository;
  let rebacStore: DrizzleRebacStoreRepository;
  let service: R22AuthzedRebacTenantIsolationService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    featureRepo = new DrizzleFeatureStateRepository(
      db,
      schema.websiteBuilderReliabilityIncidentsF09,
    );
    usageLedger = new DrizzleUsageLedgerRepository(db);
    rebacStore = new DrizzleRebacStoreRepository(db);
    service = new R22AuthzedRebacTenantIsolationService(
      featureRepo,
      usageLedger,
      new DefaultR22RebacAdapter(),
      new TenantCircuitBreaker(2, 30_000, 30_000),
      rebacStore,
    );
  });

  afterEach(() => {
    db.$client.close();
  });

  it("evaluates 2-hop group membership with role hierarchy and persists tuples in SQLite", () => {
    const res = service.create({
      tenantId: "tenant-alpha",
      actorId: "user:alice",
      idempotencyKey: "idem-group-2hop",
      input: {
        checkSubject: "user:alice",
        checkRelation: "viewer",
        checkObjectType: "project",
        checkObjectId: "p1",
        tuples: [
          {
            subject: "user:alice",
            relation: "member",
            objectType: "group",
            objectId: "eng",
            objectTenantId: "tenant-alpha",
          },
          {
            subject: "group:eng",
            relation: "editor",
            objectType: "project",
            objectId: "p1",
            objectTenantId: "tenant-alpha",
          },
        ],
      },
    });

    const payload = parsePayload(res.row.payloadJson);
    expect(res.degraded).toBe(false);
    expect(res.deduplicated).toBe(false);
    expect(payload.allowed).toBe(true);
    expect(payload.status).toBe("allowed");
    expect(payload.matchedRelations).toEqual(["editor"]);
    expect(payload.hopCount).toBe(1);
    expect(payload.cycleDetected).toBe(false);
    expect(payload.crossTenantViolationDetected).toBe(false);

    const persisted = service.listPersistedTuples("tenant-alpha");
    expect(persisted).toHaveLength(2);

    // Subsequent check reusing persisted SQLite tuples without re-sending group membership
    const deniedOwner = service.create({
      tenantId: "tenant-alpha",
      actorId: "user:alice",
      idempotencyKey: "idem-group-owner-denied",
      input: {
        checkSubject: "user:alice",
        checkRelation: "owner",
        checkObjectType: "project",
        checkObjectId: "p1",
        tuples: [
          {
            subject: "group:eng",
            relation: "editor",
            objectType: "project",
            objectId: "p1",
            objectTenantId: "tenant-alpha",
          },
        ],
      },
    });
    expect(parsePayload(deniedOwner.row.payloadJson).allowed).toBe(false);
  });

  it("evaluates 2-hop parent inheritance (workspace#owner -> project#parent)", () => {
    const res = service.create({
      tenantId: "tenant-alpha",
      actorId: "user:bob",
      idempotencyKey: "idem-parent-2hop",
      input: {
        checkSubject: "user:bob",
        checkRelation: "editor",
        checkObjectType: "project",
        checkObjectId: "p1",
        tuples: [
          {
            subject: "user:bob",
            relation: "owner",
            objectType: "workspace",
            objectId: "ws1",
            objectTenantId: "tenant-alpha",
          },
          {
            subject: "workspace:ws1",
            relation: "parent",
            objectType: "project",
            objectId: "p1",
            objectTenantId: "tenant-alpha",
          },
        ],
      },
    });

    const payload = parsePayload(res.row.payloadJson);
    expect(payload.allowed).toBe(true);
    expect(payload.status).toBe("allowed");
    expect(payload.matchedRelations).toEqual(["owner"]);
    expect(payload.hopCount).toBe(1);
    expect(payload.cycleDetected).toBe(false);
  });

  it("terminates safely on cyclic group and parent graphs without infinite recursion", () => {
    const cyclicGroup = service.create({
      tenantId: "tenant-cycle",
      actorId: "user:carol",
      idempotencyKey: "idem-cycle-group",
      input: {
        checkSubject: "user:carol",
        checkRelation: "viewer",
        checkObjectType: "project",
        checkObjectId: "p-cycle",
        tuples: [
          {
            subject: "user:carol",
            relation: "member",
            objectType: "group",
            objectId: "g1",
            objectTenantId: "tenant-cycle",
          },
          {
            subject: "group:g1",
            relation: "member",
            objectType: "group",
            objectId: "g2",
            objectTenantId: "tenant-cycle",
          },
          {
            subject: "group:g2",
            relation: "member",
            objectType: "group",
            objectId: "g1",
            objectTenantId: "tenant-cycle",
          },
        ],
      },
    });

    const groupPayload = parsePayload(cyclicGroup.row.payloadJson);
    expect(groupPayload.allowed).toBe(false);
    expect(groupPayload.cycleDetected).toBe(true);

    const cyclicParent = service.create({
      tenantId: "tenant-cycle",
      actorId: "user:carol",
      idempotencyKey: "idem-cycle-parent",
      input: {
        checkSubject: "user:carol",
        checkRelation: "editor",
        checkObjectType: "project",
        checkObjectId: "p-a",
        tuples: [
          {
            subject: "project:p-b",
            relation: "parent",
            objectType: "project",
            objectId: "p-a",
            objectTenantId: "tenant-cycle",
          },
          {
            subject: "project:p-a",
            relation: "parent",
            objectType: "project",
            objectId: "p-b",
            objectTenantId: "tenant-cycle",
          },
        ],
      },
    });

    const parentPayload = parsePayload(cyclicParent.row.payloadJson);
    expect(parentPayload.allowed).toBe(false);
    expect(parentPayload.cycleDetected).toBe(true);
  });

  it("rejects cross-tenant indirect hops and records crossTenantViolations without persisting foreign tuples", () => {
    const res = service.create({
      tenantId: "tenant-alpha",
      actorId: "user:mallory",
      idempotencyKey: "idem-cross-tenant-hop",
      input: {
        checkSubject: "user:mallory",
        checkRelation: "viewer",
        checkObjectType: "secret_vault",
        checkObjectId: "vault-99",
        tuples: [
          {
            subject: "user:mallory",
            relation: "member",
            objectType: "group",
            objectId: "shared-ops",
            objectTenantId: "tenant-alpha",
          },
          {
            subject: "group:shared-ops",
            relation: "owner",
            objectType: "secret_vault",
            objectId: "vault-99",
            objectTenantId: "tenant-beta",
          },
        ],
      },
    });

    const payload = parsePayload(res.row.payloadJson);
    expect(payload.allowed).toBe(false);
    expect(payload.status).toBe("denied");
    expect(payload.crossTenantViolationDetected).toBe(true);
    expect(payload.crossTenantViolations).toHaveLength(1);
    expect(payload.crossTenantViolations[0]?.objectTenantId).toBe(
      "tenant-beta",
    );
    expect(payload.ignoredCrossTenantTuples).toHaveLength(1);

    // Only the same-tenant tuple was persisted into tenant-alpha
    const alphaTuples = service.listPersistedTuples("tenant-alpha");
    expect(alphaTuples).toHaveLength(1);
    expect(alphaTuples[0]?.objectId).toBe("shared-ops");
    expect(service.listPersistedTuples("tenant-beta")).toHaveLength(0);
  });

  it("lookupResources returns only authorized same-tenant objects across direct, group, and parent hops", () => {
    // Seed tenant-alpha tuples via service + rebacStore
    rebacStore.upsertTuple({
      tenantId: "tenant-alpha",
      subject: "user:alice",
      relation: "member",
      objectType: "group",
      objectId: "eng",
    });
    rebacStore.upsertTuple({
      tenantId: "tenant-alpha",
      subject: "group:eng",
      relation: "owner",
      objectType: "workspace",
      objectId: "ws-core",
    });
    rebacStore.upsertTuple({
      tenantId: "tenant-alpha",
      subject: "workspace:ws-core",
      relation: "parent",
      objectType: "project",
      objectId: "proj-inherited",
    });
    rebacStore.upsertTuple({
      tenantId: "tenant-alpha",
      subject: "user:alice",
      relation: "editor",
      objectType: "project",
      objectId: "proj-direct",
    });
    rebacStore.upsertTuple({
      tenantId: "tenant-alpha",
      subject: "user:bob",
      relation: "owner",
      objectType: "project",
      objectId: "proj-bob-only",
    });

    // Seed tenant-beta tuple for the same subject name to verify tenant isolation
    rebacStore.upsertTuple({
      tenantId: "tenant-beta",
      subject: "user:alice",
      relation: "owner",
      objectType: "project",
      objectId: "proj-foreign-tenant",
    });

    const viewerProjects = service.lookupResources({
      tenantId: "tenant-alpha",
      subject: "user:alice",
      relation: "viewer",
      objectType: "project",
    });
    expect(viewerProjects).toEqual(["proj-direct", "proj-inherited"]);

    const ownerProjects = service.lookupResources({
      tenantId: "tenant-alpha",
      subject: "user:alice",
      relation: "owner",
      objectType: "project",
    });
    expect(ownerProjects).toEqual(["proj-inherited"]);
  });

  it("enqueues transactional outbox events and verifies SHA-256 receipts on replayOutbox", () => {
    service.create({
      tenantId: "tenant-outbox",
      actorId: "user:dave",
      idempotencyKey: "idem-outbox-1",
      input: {
        checkSubject: "user:dave",
        checkRelation: "owner",
        checkObjectType: "workspace",
        checkObjectId: "ws-1",
        tuples: [
          {
            subject: "user:dave",
            relation: "owner",
            objectType: "workspace",
            objectId: "ws-1",
            objectTenantId: "tenant-outbox",
          },
        ],
      },
    });

    const firstReplay = service.replayOutbox({
      tenantId: "tenant-outbox",
      actorId: "worker:outbox",
      limit: 10,
    });

    expect(firstReplay.replayedCount).toBe(1);
    expect(firstReplay.entries).toHaveLength(1);

    const entry = firstReplay.entries[0]!;
    expect(entry.status).toBe("dispatched");
    expect(entry.eventType).toBe(F09_EVENT_TYPE);
    expect(entry.attempts).toBe(1);
    expect(entry.dispatchedAt).not.toBeNull();
    expect(entry.receiptHash).toMatch(/^[0-9a-f]{64}$/);

    const expectedReceipt = sha256Checksum({
      outboxId: entry.id,
      tenantId: entry.tenantId,
      eventType: entry.eventType,
      payloadJson: entry.payloadJson,
      dispatchedAt: entry.dispatchedAt,
    });
    expect(entry.receiptHash).toBe(expectedReceipt);

    // Second replay has no pending entries left
    const secondReplay = service.replayOutbox({
      tenantId: "tenant-outbox",
      actorId: "worker:outbox",
    });
    expect(secondReplay.replayedCount).toBe(0);
    expect(secondReplay.entries).toEqual([]);
  });

  it("fails closed with allowed: false on degraded adapter and open circuit breaker", () => {
    const degraded1 = service.create({
      tenantId: "tenant-degraded",
      actorId: "user:eve",
      idempotencyKey: "idem-degraded-1",
      input: {
        checkSubject: "user:eve",
        checkRelation: "viewer",
        checkObjectType: "project",
        checkObjectId: "p1",
        tuples: [
          {
            subject: "user:eve",
            relation: "owner",
            objectType: "project",
            objectId: "p1",
            objectTenantId: "tenant-degraded",
          },
        ],
        simulateDegraded: true,
      },
    });

    const payload1 = parsePayload(degraded1.row.payloadJson);
    expect(degraded1.degraded).toBe(true);
    expect(payload1.allowed).toBe(false);
    expect(payload1.status).toBe("degraded_fallback");
    expect(payload1.degradedReason).toBe("OWN19_REBAC_UNAVAILABLE");

    // Second failure trips circuit breaker (threshold = 2)
    service.create({
      tenantId: "tenant-degraded",
      actorId: "user:eve",
      idempotencyKey: "idem-degraded-2",
      input: {
        checkSubject: "user:eve",
        checkRelation: "viewer",
        checkObjectType: "project",
        checkObjectId: "p1",
        tuples: [
          {
            subject: "user:eve",
            relation: "owner",
            objectType: "project",
            objectId: "p1",
            objectTenantId: "tenant-degraded",
          },
        ],
        simulateDegraded: true,
      },
    });

    // Third call with healthy input is still fail-closed while breaker is open
    const breakerOpen = service.create({
      tenantId: "tenant-degraded",
      actorId: "user:eve",
      idempotencyKey: "idem-degraded-3",
      input: {
        checkSubject: "user:eve",
        checkRelation: "viewer",
        checkObjectType: "project",
        checkObjectId: "p1",
        tuples: [
          {
            subject: "user:eve",
            relation: "owner",
            objectType: "project",
            objectId: "p1",
            objectTenantId: "tenant-degraded",
          },
        ],
      },
    });

    const payload3 = parsePayload(breakerOpen.row.payloadJson);
    expect(breakerOpen.degraded).toBe(true);
    expect(payload3.allowed).toBe(false);
    expect(payload3.degradedReason).toBe("CIRCUIT_BREAKER_OPEN");

    // lookupResources also fails closed when circuit breaker is open
    expect(
      service.lookupResources({
        tenantId: "tenant-degraded",
        subject: "user:eve",
        relation: "viewer",
        objectType: "project",
      }),
    ).toEqual([]);
  });

  it("preserves backward compatibility for 2-arg constructor and existing CRUD + SSE methods", () => {
    const legacyService = new R22AuthzedRebacTenantIsolationService(
      featureRepo,
      usageLedger,
    );

    const created = legacyService.create({
      tenantId: "tenant-legacy",
      actorId: "user:frank",
      idempotencyKey: "idem-legacy-1",
      input: {
        checkSubject: "user:frank",
        checkRelation: "viewer",
        checkObjectType: "deployment",
        checkObjectId: "dep-1",
        tuples: [
          {
            subject: "user:frank",
            relation: "editor",
            objectType: "deployment",
            objectId: "dep-1",
            objectTenantId: "tenant-legacy",
          },
        ],
      },
    });

    expect(legacyService.list("tenant-legacy")).toHaveLength(1);
    expect(legacyService.getById("tenant-legacy", created.row.id)?.id).toBe(
      created.row.id,
    );
    expect(legacyService.findOwnerTenantById(created.row.id)).toBe(
      "tenant-legacy",
    );

    const sse = legacyService.streamSse("tenant-legacy", created.row.id);
    expect(sse).toContain(`event: ${F09_EVENT_TYPE}`);

    const updated = legacyService.update({
      tenantId: "tenant-legacy",
      actorId: "user:frank",
      id: created.row.id,
      input: {
        expectedVersion: 1,
        status: "denied",
      },
    });
    expect(updated?.version).toBe(2);
    expect(updated?.status).toBe("denied");

    expect(
      legacyService.softDelete({
        tenantId: "tenant-legacy",
        actorId: "user:frank",
        id: created.row.id,
      }),
    ).toBe(true);
    expect(legacyService.getById("tenant-legacy", created.row.id)).toBeNull();
  });
});
