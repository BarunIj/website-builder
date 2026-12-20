import { beforeEach, describe, expect, it } from "vitest";
import {
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  type ProdDb,
  createProdSqliteDb,
} from "../../src/server/prod/db_repositories";
import {
  R36_F67_FEATURE_ID,
  SwarmEscalationAccessDeniedError,
  SwarmEscalationNotFoundError,
} from "./swarm_escalation_contracts";
import { SwarmEscalationService } from "./swarm_escalation_service";

describe("SwarmEscalationService (R36-F67)", () => {
  let db: ProdDb;
  let clock: number;
  let service: SwarmEscalationService;
  let ledgerRepo: DrizzleUsageLedgerRepository;

  const baseInput = {
    name: "Checkout Redesign Escalation",
    idempotencyKey: "esc-idem-001",
    projectId: "proj-checkout",
    repoId: "repo-acme-web",
    prdMarkdown:
      "# Checkout PRD\n- Support one-click payments\n- Zero context loss",
    astMap: {
      "src/app/checkout.tsx": { exports: ["CheckoutPage"], lines: 180 },
      "src/lib/payments.ts": { exports: ["chargeCard"], lines: 95 },
    },
    gitRef: "refs/heads/feat/checkout-v2",
  };

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    clock = 1_760_000_000_000;
    service = new SwarmEscalationService(db, { nowMs: () => clock });
    ledgerRepo = new DrizzleUsageLedgerRepository(db);
  });

  it("supports full CRUD lifecycle and soft delete", () => {
    const created = service.createEscalation("tenant-a", "actor-1", baseInput);
    expect(created.replayed).toBe(false);
    expect(created.record.version).toBe(1);
    expect(created.record.status).toBe("ready");
    expect(created.record.name).toBe(baseInput.name);

    const fetched = service.getEscalation("tenant-a", created.record.id);
    expect(fetched?.id).toBe(created.record.id);

    const list = service.listEscalations("tenant-a");
    expect(list).toHaveLength(1);

    clock += 1_000;
    const updated = service.updateEscalation(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        expectedVersion: 1,
        name: "Checkout Redesign Escalation v2",
        notes: "Ready for R11 autonomous swarm",
      },
    );
    expect(updated?.version).toBe(2);
    expect(updated?.name).toBe("Checkout Redesign Escalation v2");
    expect(updated?.payload.notes).toBe("Ready for R11 autonomous swarm");

    const deleted = service.deleteEscalation(
      "tenant-a",
      "actor-1",
      created.record.id,
    );
    expect(deleted).toBe(true);
    expect(service.getEscalation("tenant-a", created.record.id)).toBeNull();
    expect(service.listEscalations("tenant-a")).toHaveLength(0);
    expect(
      service.deleteEscalation("tenant-a", "actor-1", created.record.id),
    ).toBe(false);
  });

  it("deduplicates createEscalation calls with the same idempotencyKey", () => {
    const first = service.createEscalation("tenant-a", "actor-1", baseInput);
    const second = service.createEscalation("tenant-a", "actor-1", {
      ...baseInput,
      name: "Should Be Ignored On Replay",
    });

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(second.record.name).toBe(baseInput.name);
    expect(service.listEscalations("tenant-a")).toHaveLength(1);
  });

  it("enforces optimistic locking on updateEscalation", () => {
    const created = service.createEscalation("tenant-a", "actor-1", baseInput);

    service.updateEscalation("tenant-a", "actor-1", created.record.id, {
      expectedVersion: 1,
      status: "draft",
    });

    expect(() =>
      service.updateEscalation("tenant-a", "actor-1", created.record.id, {
        expectedVersion: 1,
        status: "ready",
      }),
    ).toThrow(OptimisticLockError);
  });

  it("isolates records and handoffs strictly across tenants", () => {
    const created = service.createEscalation("tenant-a", "actor-a", baseInput);

    expect(service.getEscalation("tenant-b", created.record.id)).toBeNull();
    expect(service.listEscalations("tenant-b")).toHaveLength(0);
    expect(
      service.updateEscalation("tenant-b", "actor-b", created.record.id, {
        expectedVersion: 1,
        name: "Cross-tenant hijack",
      }),
    ).toBeNull();
    expect(
      service.deleteEscalation("tenant-b", "actor-b", created.record.id),
    ).toBe(false);
    expect(() =>
      service.triggerHandoff("tenant-b", "actor-b", created.record.id, {
        actorRole: "owner",
      }),
    ).toThrow(SwarmEscalationNotFoundError);

    service.triggerHandoff("tenant-a", "actor-a", created.record.id, {
      actorRole: "owner",
    });
    expect(service.listHandoffs("tenant-a", created.record.id)).toHaveLength(1);
    expect(service.listHandoffs("tenant-b", created.record.id)).toHaveLength(0);
  });

  it("denies viewer role via R22 repo ACL and records 403 in usage ledger", () => {
    const created = service.createEscalation("tenant-a", "actor-1", baseInput);

    expect(() =>
      service.triggerHandoff("tenant-a", "viewer-user", created.record.id, {
        actorRole: "viewer",
      }),
    ).toThrow(SwarmEscalationAccessDeniedError);

    expect(service.listHandoffs("tenant-a", created.record.id)).toHaveLength(0);

    const ledgerEntries = ledgerRepo.listByTenant(
      "tenant-a",
      R36_F67_FEATURE_ID,
    );
    const deniedEntry = ledgerEntries.find(
      (entry) =>
        entry.actorId === "viewer-user" &&
        entry.operation === "trigger_handoff",
    );
    expect(deniedEntry).toBeDefined();
    expect(deniedEntry?.statusCode).toBe(403);
    expect(deniedEntry?.units).toBe(0);
  });

  it("builds MCP+Git bundle manifest exporting PRD and AST map with SHA-256 and persists immutable handoff + ledger", () => {
    const created = service.createEscalation("tenant-a", "actor-1", baseInput);

    const result = service.triggerHandoff(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        actorRole: "maintainer",
        baseCommit: "abc123def456",
        targetSwarm: "r11_refactor_swarm",
      },
    );

    expect(result.degraded).toBe(false);
    expect(result.circuitOpen).toBe(false);
    expect(result.fallbackReason).toBeNull();
    expect(result.manifest.protocolVersion).toBe("mcp-handoff/1.0");
    expect(result.manifest.featureId).toBe(R36_F67_FEATURE_ID);
    expect(result.manifest.gitBundle).toEqual({
      format: "git-bundle-v2",
      repoId: "repo-acme-web",
      gitRef: "refs/heads/feat/checkout-v2",
      baseCommit: "abc123def456",
      includeDiffSummary: true,
    });
    expect(result.manifest.contextExport.prdIncluded).toBe(true);
    expect(result.manifest.contextExport.astMapIncluded).toBe(true);
    expect(result.manifest.contextExport.astNodeCount).toBe(2);
    expect(result.manifest.bundleSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.handoff.bundleSha256).toBe(result.manifest.bundleSha256);
    expect(result.handoff.prdIncluded).toBe(1);
    expect(result.handoff.astMapIncluded).toBe(1);
    expect(result.handoff.targetSwarm).toBe("r11_refactor_swarm");
    expect(result.escalation.status).toBe("handed_off");
    expect(result.escalation.version).toBe(2);
    expect(result.escalation.payload.handoffCount).toBe(1);
    expect(result.escalation.payload.lastHandoffBundleSha256).toBe(
      result.manifest.bundleSha256,
    );

    const handoffs = service.listHandoffs("tenant-a", created.record.id);
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]?.id).toBe(result.handoff.id);

    const ledgerEntries = ledgerRepo.listByTenant(
      "tenant-a",
      R36_F67_FEATURE_ID,
    );
    expect(ledgerEntries.some((e) => e.operation === "create_escalation")).toBe(
      true,
    );
    expect(
      ledgerEntries.some(
        (e) => e.operation === "trigger_handoff" && e.statusCode === 200,
      ),
    ).toBe(true);
  });

  it("opens tenant circuit breaker after 5 failures and returns degraded fallback", () => {
    const created = service.createEscalation("tenant-a", "actor-1", baseInput);

    for (let i = 1; i <= 4; i++) {
      const res = service.triggerHandoff(
        "tenant-a",
        "actor-1",
        created.record.id,
        { actorRole: "editor", simulateFailure: true },
      );
      expect(res.degraded).toBe(true);
      expect(res.circuitOpen).toBe(false);
      expect(res.fallbackReason).toBe("SWARM_DISPATCH_FAILED_FALLBACK_QUEUED");
      clock += 100;
    }

    const fifth = service.triggerHandoff(
      "tenant-a",
      "actor-1",
      created.record.id,
      { actorRole: "editor", simulateFailure: true },
    );
    expect(fifth.degraded).toBe(true);
    expect(fifth.circuitOpen).toBe(true);
    expect(fifth.fallbackReason).toBe("SWARM_DISPATCH_FAILED_CIRCUIT_OPENED");

    // Subsequent call while circuit is open short-circuits into degraded mode.
    const sixth = service.triggerHandoff(
      "tenant-a",
      "actor-1",
      created.record.id,
      { actorRole: "editor" },
    );
    expect(sixth.degraded).toBe(true);
    expect(sixth.circuitOpen).toBe(true);
    expect(sixth.fallbackReason).toBe("CIRCUIT_OPEN_DEGRADED_MANIFEST_QUEUED");

    expect(service.listHandoffs("tenant-a", created.record.id)).toHaveLength(6);

    const ledgerEntries = ledgerRepo.listByTenant(
      "tenant-a",
      R36_F67_FEATURE_ID,
    );
    expect(ledgerEntries.some((e) => e.statusCode === 502)).toBe(true);
    expect(ledgerEntries.some((e) => e.statusCode === 503)).toBe(true);
    expect(fifth.escalation.status).toBe("degraded");
  });
});
