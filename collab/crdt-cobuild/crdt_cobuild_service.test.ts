import { beforeEach, describe, expect, it } from "vitest";
import {
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  type ProdDb,
  createProdSqliteDb,
} from "../../src/server/prod/db_repositories";
import {
  CRDT_FEATURE_ID,
  CrdtAccessDeniedError,
  CrdtCrossTenantError,
  CrdtNotFoundError,
  CrdtTurnLockConflictError,
} from "./crdt_cobuild_contracts";
import { CrdtCobuildService } from "./crdt_cobuild_service";

describe("CrdtCobuildService (R36-F63)", () => {
  let db: ProdDb;
  let now: number;
  let service: CrdtCobuildService;
  let usageRepo: DrizzleUsageLedgerRepository;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    now = 1_765_000_000_000;
    service = new CrdtCobuildService(db, () => now);
    usageRepo = new DrizzleUsageLedgerRepository(db);
  });

  it("supports CRUD lifecycle for CRDT co-build sessions", () => {
    const created = service.createSession("tenant_a", "user_1", {
      name: "Landing Hero Co-Build",
      workspaceId: "ws_alpha",
      documentPath: "src/Hero.tsx",
      initialContent: "export function Hero() { return <h1>Hi</h1>; }",
      previewBaseUrl: "https://preview.example.com/",
    });

    expect(created.id).toMatch(/^crdt_/);
    expect(created.tenantId).toBe("tenant_a");
    expect(created.version).toBe(1);
    expect(created.payload.turnLockState).toBe("idle");
    expect(created.payload.lamportClock).toBe(0);
    expect(created.payload.lastStateSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(created.payload.previewUrl).toContain(
      `https://preview.example.com/sessions/${created.id}?clock=0&rev=`,
    );

    const fetched = service.getSession("tenant_a", created.id);
    expect(fetched.id).toBe(created.id);
    expect(fetched.name).toBe("Landing Hero Co-Build");

    const listed = service.listSessions("tenant_a");
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(created.id);

    now += 1000;
    const updated = service.updateSession("tenant_a", "user_1", created.id, {
      expectedVersion: 1,
      name: "Landing Hero v2",
      status: "paused",
    });
    expect(updated.version).toBe(2);
    expect(updated.status).toBe("paused");
    expect(updated.payload.name).toBe("Landing Hero v2");
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const created = service.createSession("tenant_a", "user_1", {
      name: "Versioned Session",
      workspaceId: "ws_alpha",
    });

    service.updateSession("tenant_a", "user_1", created.id, {
      expectedVersion: 1,
      name: "Updated Name",
    });

    expect(() =>
      service.updateSession("tenant_a", "user_1", created.id, {
        expectedVersion: 1,
        name: "Conflicting Name",
      }),
    ).toThrow(OptimisticLockError);
  });

  it("soft deletes a session and hides it from subsequent reads", () => {
    const created = service.createSession("tenant_a", "user_1", {
      name: "Disposable Session",
      workspaceId: "ws_alpha",
    });

    expect(service.deleteSession("tenant_a", "user_1", created.id)).toBe(true);
    expect(service.deleteSession("tenant_a", "user_1", created.id)).toBe(false);
    expect(service.listSessions("tenant_a")).toHaveLength(0);
    expect(() => service.getSession("tenant_a", created.id)).toThrow(
      CrdtNotFoundError,
    );
  });

  it("enforces strict cross-tenant isolation", () => {
    const created = service.createSession("tenant_a", "user_1", {
      name: "Secret Session",
      workspaceId: "ws_a",
    });

    expect(service.listSessions("tenant_b")).toHaveLength(0);
    expect(() => service.getSession("tenant_b", created.id)).toThrow(
      CrdtCrossTenantError,
    );
    expect(() =>
      service.updateSession("tenant_b", "user_2", created.id, {
        expectedVersion: 1,
        name: "Hijack",
      }),
    ).toThrow(CrdtCrossTenantError);
    expect(() =>
      service.deleteSession("tenant_b", "user_2", created.id),
    ).toThrow(CrdtCrossTenantError);
    expect(() =>
      service.applyOp("tenant_b", "user_2", created.id, {
        opType: "edit",
        documentPath: "src/App.tsx",
        patchContent: "// tamper",
        clientClock: 1,
      }),
    ).toThrow(CrdtCrossTenantError);
  });

  it("rejects viewer ACL mutations and lock requests", () => {
    const created = service.createSession("tenant_a", "user_1", {
      name: "ACL Session",
      workspaceId: "ws_alpha",
    });

    expect(() =>
      service.createSession("tenant_a", "viewer_1", {
        name: "Blocked Session",
        workspaceId: "ws_alpha",
        actorRole: "viewer",
      }),
    ).toThrow(CrdtAccessDeniedError);

    expect(() =>
      service.applyOp("tenant_a", "viewer_1", created.id, {
        opType: "edit",
        documentPath: "src/App.tsx",
        patchContent: "// denied",
        clientClock: 1,
        actorRole: "viewer",
      }),
    ).toThrow(CrdtAccessDeniedError);

    expect(() =>
      service.applyOp("tenant_a", "viewer_1", created.id, {
        opType: "acquire_lock",
        documentPath: "src/App.tsx",
        clientClock: 2,
        actorRole: "viewer",
      }),
    ).toThrow(CrdtAccessDeniedError);
  });

  it("enforces turn-lock FSM conflict, commit, and admin release", () => {
    const created = service.createSession("tenant_a", "alice", {
      name: "Turn Lock Session",
      workspaceId: "ws_alpha",
      documentPath: "src/Page.tsx",
      initialContent: "const title = 'v0';",
    });

    // Alice acquires turn lock
    const acquired = service.applyOp("tenant_a", "alice", created.id, {
      opType: "acquire_lock",
      documentPath: "src/Page.tsx",
      clientClock: 0,
      actorRole: "editor",
    });
    expect(acquired.turnLockState).toBe("locked");
    expect(acquired.session.payload.lockHolderId).toBe("alice");

    // Bob is blocked from acquiring, editing, prompting, committing, or releasing
    for (const opType of [
      "acquire_lock",
      "edit",
      "prompt_enqueue",
      "commit_lock",
      "release_lock",
    ] as const) {
      let caught: unknown;
      try {
        service.applyOp("tenant_a", "bob", created.id, {
          opType,
          documentPath: "src/Page.tsx",
          patchContent: "// bob edit",
          clientClock: 1,
          actorRole: "editor",
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CrdtTurnLockConflictError);
      expect((caught as CrdtTurnLockConflictError).code).toBe(
        "CRDT_TURN_LOCK_CONFLICT",
      );
    }

    // Alice commits lock and merges patch -> FSM returns to idle
    const committed = service.applyOp("tenant_a", "alice", created.id, {
      opType: "commit_lock",
      documentPath: "src/Page.tsx",
      patchContent: "const subtitle = 'ready';",
      clientClock: 1,
      actorRole: "editor",
    });
    expect(committed.turnLockState).toBe("idle");
    expect(committed.session.payload.lockHolderId).toBeNull();
    expect(committed.session.payload.content).toContain("subtitle = 'ready'");

    // Bob can now acquire and admin can force release
    const bobLocked = service.applyOp("tenant_a", "bob", created.id, {
      opType: "acquire_lock",
      documentPath: "src/Page.tsx",
      clientClock: 2,
      actorRole: "editor",
    });
    expect(bobLocked.turnLockState).toBe("locked");

    const adminReleased = service.applyOp("tenant_a", "admin_1", created.id, {
      opType: "release_lock",
      documentPath: "src/Page.tsx",
      clientClock: 3,
      actorRole: "admin",
    });
    expect(adminReleased.turnLockState).toBe("idle");
    expect(adminReleased.session.payload.lockHolderId).toBeNull();
  });

  it("merges Lamport clocks monotonically across out-of-order clients", () => {
    const created = service.createSession("tenant_a", "alice", {
      name: "Clock Session",
      workspaceId: "ws_alpha",
    });

    const first = service.applyOp("tenant_a", "alice", created.id, {
      opType: "edit",
      documentPath: "src/App.tsx",
      patchContent: "line 1",
      clientClock: 10,
    });
    expect(first.clockTick).toBe(11);

    const second = service.applyOp("tenant_a", "bob", created.id, {
      opType: "edit",
      documentPath: "src/App.tsx",
      patchContent: "line 2",
      clientClock: 3,
    });
    expect(second.clockTick).toBe(12);
    expect(second.session.payload.lamportClock).toBe(12);
  });

  it("opens tenant circuit breaker after 5 sync failures and returns degraded fallback", () => {
    const created = service.createSession("tenant_cb", "alice", {
      name: "Resilience Session",
      workspaceId: "ws_cb",
      initialContent: "stable",
    });

    for (let i = 0; i < 5; i += 1) {
      now += 100;
      const res = service.applyOp("tenant_cb", "alice", created.id, {
        opType: "edit",
        documentPath: "src/App.tsx",
        patchContent: `fail-${i}`,
        clientClock: i,
        simulateSyncFailure: true,
      });
      expect(res.degraded).toBe(true);
      expect(res.session.payload.content).toBe("stable");
    }

    // Breaker is now open; even a normal op degrades gracefully
    now += 100;
    const fallback = service.applyOp("tenant_cb", "alice", created.id, {
      opType: "edit",
      documentPath: "src/App.tsx",
      patchContent: "should-not-apply-while-open",
      clientClock: 10,
      simulateSyncFailure: false,
    });
    expect(fallback.degraded).toBe(true);
    expect(fallback.session.payload.content).toBe("stable");

    // Advance past 30s cooldown; breaker closes and normal op succeeds
    now += 31_000;
    const recovered = service.applyOp("tenant_cb", "alice", created.id, {
      opType: "edit",
      documentPath: "src/App.tsx",
      patchContent: "recovered-patch",
      clientClock: 11,
      simulateSyncFailure: false,
    });
    expect(recovered.degraded).toBe(false);
    expect(recovered.session.payload.content).toContain("recovered-patch");
  });

  it("persists immutable CRDT ops and usage ledger entries", () => {
    const created = service.createSession("tenant_a", "alice", {
      name: "Ledger Session",
      workspaceId: "ws_alpha",
    });

    now += 50;
    const edit = service.applyOp("tenant_a", "alice", created.id, {
      opType: "edit",
      documentPath: "src/App.tsx",
      patchContent: "export const ok = true;",
      clientClock: 1,
    });

    now += 50;
    const prompt = service.applyOp("tenant_a", "alice", created.id, {
      opType: "prompt_enqueue",
      documentPath: "src/App.tsx",
      patchContent: "Add responsive navbar",
      clientClock: 2,
    });

    const ops = service.listOps("tenant_a", created.id);
    expect(ops).toHaveLength(2);
    expect(ops[0]?.id).toBe(prompt.op.id);
    expect(ops[0]?.opType).toBe("prompt_enqueue");
    expect(ops[0]?.clockTick).toBe(3);
    expect(ops[0]?.stateSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(ops[1]?.id).toBe(edit.op.id);
    expect(ops[1]?.opType).toBe("edit");
    expect(ops[1]?.clockTick).toBe(2);

    const ledgerEntries = usageRepo.listByTenant("tenant_a", CRDT_FEATURE_ID);
    expect(ledgerEntries.length).toBeGreaterThanOrEqual(3);
  });
});
