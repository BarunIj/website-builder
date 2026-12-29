import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  OWNXX_PROVIDER_UNAVAILABLE,
  signContextToken,
  TenantCircuitBreaker,
  verifyContextToken,
} from "./final_platform_integration_adapter";
import {
  F40_CLOUD_EVENT_TYPE,
  F40_CONTRACT,
  F40_FEATURE_ID,
} from "./final_platform_integration_schema";
import {
  BindingNotFoundError,
  type DrizzleFeatureStateRepositoryLike,
  type DrizzlePlatformEventRepositoryLike,
  type FeatureStateRow,
  FinalPlatformIntegrationService,
  OptimisticLockConflictError,
  type PlatformEventRecord,
  type ProdDb,
} from "./final_platform_integration_service";

function createInMemoryDb(): ProdDb {
  const bindings: FeatureStateRow[] = [];
  const events: PlatformEventRecord[] = [];

  const bindingRepo: DrizzleFeatureStateRepositoryLike = {
    async create({ tenantId, idempotencyKey, status, payload }) {
      const existing = bindings.find(
        (b) =>
          b.tenantId === tenantId &&
          b.idempotencyKey === idempotencyKey &&
          b.deletedAt === null,
      );
      if (existing) {
        return { row: { ...existing }, deduplicated: true };
      }
      const now = new Date().toISOString();
      const row: FeatureStateRow = {
        id: randomUUID(),
        tenantId,
        idempotencyKey,
        status,
        version: 1,
        payload: { ...payload },
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      bindings.push(row);
      return { row: { ...row }, deduplicated: false };
    },
    async listByTenant(tenantId, limit) {
      const filtered = bindings
        .filter((b) => b.tenantId === tenantId && b.deletedAt === null)
        .map((b) => ({ ...b }));
      return limit !== undefined ? filtered.slice(0, limit) : filtered;
    },
    async findById(tenantId, id) {
      const found = bindings.find(
        (b) => b.tenantId === tenantId && b.id === id,
      );
      return found ? { ...found } : null;
    },
    async updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion,
      status,
      payload,
    }) {
      const found = bindings.find(
        (b) => b.tenantId === tenantId && b.id === id && b.deletedAt === null,
      );
      if (!found || found.version !== expectedVersion) {
        return null;
      }
      found.version += 1;
      if (status !== undefined) {
        found.status = status;
      }
      if (payload !== undefined) {
        found.payload = { ...payload };
      }
      found.updatedAt = new Date().toISOString();
      return { ...found };
    },
    async softDelete({ tenantId, id }) {
      const found = bindings.find(
        (b) => b.tenantId === tenantId && b.id === id && b.deletedAt === null,
      );
      if (!found) {
        return null;
      }
      found.deletedAt = new Date().toISOString();
      found.updatedAt = found.deletedAt;
      return { ...found };
    },
  };

  const eventRepo: DrizzlePlatformEventRepositoryLike = {
    async append({
      tenantId,
      bindingId,
      targetRepo,
      eventType,
      hopMs,
      degraded,
      eventSha256,
      nowMs,
    }) {
      const record: PlatformEventRecord = {
        id: randomUUID(),
        tenantId,
        bindingId,
        targetRepo,
        eventType,
        hopMs,
        degraded,
        eventSha256,
        createdAt: new Date(nowMs ?? Date.now()).toISOString(),
      };
      events.push(record);
      return { ...record };
    },
    async listByBinding(tenantId, bindingId, limit) {
      const filtered = events
        .filter((e) => e.tenantId === tenantId && e.bindingId === bindingId)
        .map((e) => ({ ...e }));
      return limit !== undefined ? filtered.slice(0, limit) : filtered;
    },
  };

  return {
    websiteBuilderPlatformIntegrationBindingsF40: bindingRepo,
    platformEvents: eventRepo,
  };
}

describe("R36-F40 Final Platform Integration (P5: Atelier Creative Studio)", () => {
  const SECRET = "test-hmac-secret-r36-f40";

  it("signs and verifies HMAC-SHA256 OIDC/ReBAC context tokens with tamper & expiry checks", () => {
    const token = signContextToken(
      {
        sub: "actor-1",
        tenantId: "tenant-a",
        platformId: "P5-atelier-creative-studio",
        scopes: ["platform:binding:write"],
        zedToken: "zed-123",
        iat: 1_700_000_000,
        exp: 1_700_000_300,
      },
      SECRET,
    );

    const ok = verifyContextToken(token, SECRET, 1_700_000_100 * 1000);
    expect(ok.valid).toBe(true);
    if (ok.valid) {
      expect(ok.claims.tenantId).toBe("tenant-a");
      expect(ok.claims.zedToken).toBe("zed-123");
    }

    const tampered = `${token.slice(0, -2)}xx`;
    expect(
      verifyContextToken(tampered, SECRET, 1_700_000_100 * 1000).valid,
    ).toBe(false);
    expect(verifyContextToken(token, SECRET, 1_700_000_301 * 1000)).toEqual({
      valid: false,
      reason: "token_expired",
    });
  });

  it("supports full CRUD lifecycle and emits CloudEvents 1.0 envelopes", async () => {
    const service = new FinalPlatformIntegrationService({
      db: createInMemoryDb(),
      signingSecret: SECRET,
    });

    const created = await service.createBinding(
      "tenant-a",
      "actor-1",
      "idem-crud-1",
      { zedToken: "zed-abc" },
    );

    expect(created.deduplicated).toBe(false);
    expect(created.row.status).toBe("active");
    expect(created.row.version).toBe(1);
    expect(created.row.payload.platformId).toBe("P5-atelier-creative-studio");
    expect(created.row.payload.participatingRepos).toEqual([
      "R05",
      "R09",
      "R17",
      "R23",
      "R30",
      "R36",
    ]);
    expect(created.row.payload.standaloneGuarantee).toBe(true);
    expect(created.event.specversion).toBe("1.0");
    expect(created.event.type).toBe(F40_CLOUD_EVENT_TYPE);
    expect(created.event.data).toMatchObject({
      featureId: F40_FEATURE_ID,
      contract: F40_CONTRACT,
    });

    const listed = await service.listBindings("tenant-a");
    expect(listed).toHaveLength(1);

    const fetched = await service.getBinding("tenant-a", created.row.id);
    expect(fetched.id).toBe(created.row.id);

    const updated = await service.updateBinding(
      "tenant-a",
      "actor-2",
      created.row.id,
      {
        expectedVersion: 1,
        status: "paused",
        zedToken: "zed-updated",
      },
    );
    expect(updated.version).toBe(2);
    expect(updated.status).toBe("paused");
    expect(updated.payload.zedToken).toBe("zed-updated");

    const deleted = await service.softDeleteBinding(
      "tenant-a",
      "actor-2",
      created.row.id,
    );
    expect(deleted.deletedAt).not.toBeNull();
    expect(await service.listBindings("tenant-a")).toHaveLength(0);
    await expect(
      service.getBinding("tenant-a", created.row.id),
    ).rejects.toBeInstanceOf(BindingNotFoundError);
  });

  it("deduplicates createBinding requests by idempotencyKey", async () => {
    const service = new FinalPlatformIntegrationService({
      db: createInMemoryDb(),
      signingSecret: SECRET,
    });

    const first = await service.createBinding(
      "tenant-a",
      "actor-1",
      "idem-dup-1",
      {},
    );
    const second = await service.createBinding(
      "tenant-a",
      "actor-1",
      "idem-dup-1",
      {},
    );

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.row.id).toBe(first.row.id);
  });

  it("rejects stale optimistic lock updates", async () => {
    const service = new FinalPlatformIntegrationService({
      db: createInMemoryDb(),
      signingSecret: SECRET,
    });

    const { row } = await service.createBinding(
      "tenant-a",
      "actor-1",
      "idem-lock-1",
      {},
    );

    await service.updateBinding("tenant-a", "actor-1", row.id, {
      expectedVersion: 1,
      status: "degraded",
    });

    await expect(
      service.updateBinding("tenant-a", "actor-1", row.id, {
        expectedVersion: 1,
        status: "active",
      }),
    ).rejects.toBeInstanceOf(OptimisticLockConflictError);
  });

  it("dispatches cross-repo events within <25ms SLA and persists to ledger", async () => {
    const service = new FinalPlatformIntegrationService({
      db: createInMemoryDb(),
      signingSecret: SECRET,
    });

    const { row } = await service.createBinding(
      "tenant-a",
      "actor-1",
      "idem-dispatch-1",
      {},
    );

    const dispatched = await service.dispatchEvent("tenant-a", "actor-1", {
      bindingId: row.id,
      targetRepo: "R17",
      eventType: "studio.canvas.synced",
      payload: { artifactId: "art-42" },
    });

    expect(dispatched.degraded).toBe(false);
    expect(dispatched.standaloneFallbackUsed).toBe(false);
    expect(dispatched.hopMs).toBeLessThan(25);
    expect(dispatched.withinSla).toBe(true);
    expect(dispatched.eventRecord.eventSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(dispatched.cloudEvent.type).toBe(F40_CLOUD_EVENT_TYPE);

    const ledger = await service.listEvents("tenant-a", row.id);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.id).toBe(dispatched.eventRecord.id);
    expect(ledger[0]?.targetRepo).toBe("R17");
  });

  it("falls back gracefully in standalone mode (<500ms) during simulated peer outage", async () => {
    const breaker = new TenantCircuitBreaker(5, 30_000, 30_000);
    const service = new FinalPlatformIntegrationService({
      db: createInMemoryDb(),
      signingSecret: SECRET,
      circuitBreaker: breaker,
    });

    const { row } = await service.createBinding(
      "tenant-a",
      "actor-1",
      "idem-chaos-1",
      {},
    );

    const dispatched = await service.dispatchEvent("tenant-a", "actor-1", {
      bindingId: row.id,
      targetRepo: "R24",
      eventType: "peer.sync.requested",
      simulatePeerOutage: true,
      payload: { retry: 1 },
    });

    expect(dispatched.degraded).toBe(true);
    expect(dispatched.standaloneFallbackUsed).toBe(true);
    expect(dispatched.errorCode).toBe(OWNXX_PROVIDER_UNAVAILABLE);
    expect(dispatched.hopMs).toBeLessThan(500);
    expect(dispatched.withinSla).toBe(true);
    expect(dispatched.eventRecord.degraded).toBe(true);
  });

  it("opens tenant circuit breaker after 5 consecutive failures without impacting other tenants", async () => {
    const breaker = new TenantCircuitBreaker(5, 30_000, 30_000);
    const service = new FinalPlatformIntegrationService({
      db: createInMemoryDb(),
      signingSecret: SECRET,
      circuitBreaker: breaker,
    });

    const bindingA = await service.createBinding(
      "tenant-a",
      "actor-a",
      "idem-cb-a",
      {},
    );
    const bindingB = await service.createBinding(
      "tenant-b",
      "actor-b",
      "idem-cb-b",
      {},
    );

    for (let i = 0; i < 5; i += 1) {
      await service.dispatchEvent("tenant-a", "actor-a", {
        bindingId: bindingA.row.id,
        targetRepo: "R08",
        eventType: "peer.ping",
        simulatePeerOutage: true,
      });
    }

    expect(breaker.isOpen("tenant-a")).toBe(true);
    expect(breaker.isOpen("tenant-b")).toBe(false);

    // Tenant A auto-degrades because circuit is open even without simulatePeerOutage
    const tripped = await service.dispatchEvent("tenant-a", "actor-a", {
      bindingId: bindingA.row.id,
      targetRepo: "R08",
      eventType: "peer.ping",
    });
    expect(tripped.degraded).toBe(true);
    expect(tripped.errorCode).toBe(OWNXX_PROVIDER_UNAVAILABLE);

    // Tenant B remains unaffected
    const healthy = await service.dispatchEvent("tenant-b", "actor-b", {
      bindingId: bindingB.row.id,
      targetRepo: "R08",
      eventType: "peer.ping",
    });
    expect(healthy.degraded).toBe(false);
  });

  it("enforces strict cross-tenant isolation across reads, updates, deletes, and events", async () => {
    const service = new FinalPlatformIntegrationService({
      db: createInMemoryDb(),
      signingSecret: SECRET,
    });

    const { row } = await service.createBinding(
      "tenant-a",
      "actor-a",
      "idem-iso-1",
      {},
    );
    await service.dispatchEvent("tenant-a", "actor-a", {
      bindingId: row.id,
      targetRepo: "R05",
      eventType: "studio.saved",
    });

    expect(await service.listBindings("tenant-b")).toHaveLength(0);
    await expect(service.getBinding("tenant-b", row.id)).rejects.toBeInstanceOf(
      BindingNotFoundError,
    );
    await expect(
      service.updateBinding("tenant-b", "actor-b", row.id, {
        expectedVersion: 1,
        status: "archived",
      }),
    ).rejects.toBeInstanceOf(BindingNotFoundError);
    await expect(
      service.softDeleteBinding("tenant-b", "actor-b", row.id),
    ).rejects.toBeInstanceOf(BindingNotFoundError);
    await expect(
      service.dispatchEvent("tenant-b", "actor-b", {
        bindingId: row.id,
        targetRepo: "R05",
        eventType: "studio.hijack",
      }),
    ).rejects.toBeInstanceOf(BindingNotFoundError);
    await expect(service.listEvents("tenant-b", row.id)).rejects.toBeInstanceOf(
      BindingNotFoundError,
    );
  });
});
