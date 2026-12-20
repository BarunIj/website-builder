import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  computeStateVectorDiff,
  mergeLwwState,
  pruneExpiredPresence,
} from "./r11_crdt_multiplayer_co_editing_presence_adapter";
import {
  CrdtDeltaApplySchema,
  CrdtSnapshotCreateSchema,
  CrdtSnapshotPatchSchema,
  F22_CLOUD_EVENT_TYPE,
  F22_CONTRACT,
  F22_FEATURE_ID,
  PresenceHeartbeatSchema,
} from "./r11_crdt_multiplayer_co_editing_presence_schema";
import {
  OptimisticLockConflictError,
  R11CrdtMultiplayerService,
} from "./r11_crdt_multiplayer_co_editing_presence_service";

function makeTestService() {
  const db = createProdSqliteDb(":memory:");
  const circuitBreaker = new TenantCircuitBreaker();
  const service = new R11CrdtMultiplayerService({ db, circuitBreaker });
  return { db, circuitBreaker, service };
}

describe("R36-F22 R11 CRDT Multiplayer Co-Editing & Presence", () => {
  it("creates a snapshot with idempotency deduplication", async () => {
    const { service } = makeTestService();
    const input = CrdtSnapshotCreateSchema.parse({
      docId: "doc-home-hero",
      roomName: "room-home-hero",
      initialState: { headline: "Hello World" },
    });

    const first = await service.createSnapshot({
      tenantId: "tenant-alpha",
      actorId: "actor:alice",
      idempotencyKey: "idem-crdt-1",
      input,
    });
    const second = await service.createSnapshot({
      tenantId: "tenant-alpha",
      actorId: "actor:alice",
      idempotencyKey: "idem-crdt-1",
      input,
    });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.row.id).toBe(first.row.id);
    expect(first.event.type).toBe(F22_CLOUD_EVENT_TYPE);
    expect(first.row.payloadJson).toContain(F22_FEATURE_ID);
    expect(first.row.payloadJson).toContain(F22_CONTRACT);
  });

  it("performs commutative and idempotent LWW CRDT merges with vector-clock diff", () => {
    const base = mergeLwwState({}, { title: "v0" }, 1, "client-a").merged;

    const ab = mergeLwwState(
      mergeLwwState(base, { title: "from-a" }, 5, "client-a").merged,
      { title: "from-b" },
      5,
      "client-b",
    );
    const ba = mergeLwwState(
      mergeLwwState(base, { title: "from-b" }, 5, "client-b").merged,
      { title: "from-a" },
      5,
      "client-a",
    );

    expect(ab.merged.title.value).toBe("from-b");
    expect(ba.merged.title.value).toBe("from-b");
    expect(ab.snapshotSha256).toBe(ba.snapshotSha256);

    const idempotent = mergeLwwState(
      ab.merged,
      { title: "from-b" },
      5,
      "client-b",
    );
    expect(idempotent.snapshotSha256).toBe(ab.snapshotSha256);

    const diff = computeStateVectorDiff(
      { "client-a": 5, "client-b": 2 },
      { "client-a": 5, "client-b": 7, "client-c": 3 },
    );
    expect(diff.missingKeys).toEqual(["client-b", "client-c"]);
    expect(diff.remoteAhead["client-b"]).toEqual({
      localClock: 2,
      remoteClock: 7,
    });
    expect(diff.remoteAhead["client-c"]).toEqual({
      localClock: 0,
      remoteClock: 3,
    });
  });

  it("applies deltas, persists delta log, and emits CloudEvent", async () => {
    const { service } = makeTestService();
    const created = await service.createSnapshot({
      tenantId: "tenant-collab",
      actorId: "actor:alice",
      idempotencyKey: "idem-delta-1",
      input: CrdtSnapshotCreateSchema.parse({
        docId: "doc-pricing",
        roomName: "room-pricing",
        initialState: { plan: "starter" },
      }),
    });

    const applied = await service.applyDelta({
      tenantId: "tenant-collab",
      actorId: "actor:bob",
      id: created.row.id,
      input: CrdtDeltaApplySchema.parse({
        docId: "doc-pricing",
        clientId: "client-bob",
        lamportClock: 3,
        entries: { plan: "pro", seats: 10 },
      }),
    });

    expect(applied.merged.plan.value).toBe("pro");
    expect(applied.merged.seats.value).toBe(10);
    expect(applied.event.type).toBe(F22_CLOUD_EVENT_TYPE);
    expect(applied.row.version).toBe(created.row.version + 1);

    const deltas = await service.listDeltas("tenant-collab", "doc-pricing");
    expect(deltas).toHaveLength(1);
    expect(deltas[0].id).toBe(applied.delta.id);
    expect(deltas[0].lamportClock).toBe(3);
  });

  it("throws OptimisticLockConflictError (409) on stale expectedVersion", async () => {
    const { service } = makeTestService();
    const created = await service.createSnapshot({
      tenantId: "tenant-lock",
      actorId: "actor:alice",
      idempotencyKey: "idem-lock-1",
      input: CrdtSnapshotCreateSchema.parse({
        docId: "doc-lock",
        roomName: "room-lock",
      }),
    });

    const updated = await service.updateSnapshot({
      tenantId: "tenant-lock",
      actorId: "actor:alice",
      id: created.row.id,
      input: CrdtSnapshotPatchSchema.parse({
        expectedVersion: created.row.version,
        roomName: "room-lock-renamed",
        maxEditors: 50,
      }),
    });
    expect(updated.version).toBe(created.row.version + 1);

    await expect(
      service.updateSnapshot({
        tenantId: "tenant-lock",
        actorId: "actor:alice",
        id: created.row.id,
        input: CrdtSnapshotPatchSchema.parse({
          expectedVersion: created.row.version,
          status: "paused",
        }),
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof OptimisticLockConflictError && err.statusCode === 409,
    );
  });

  it("enforces strict cross-tenant isolation across reads, lists, deltas, and deletes", async () => {
    const { service } = makeTestService();
    const created = await service.createSnapshot({
      tenantId: "tenant-one",
      actorId: "actor:one",
      idempotencyKey: "idem-iso-1",
      input: CrdtSnapshotCreateSchema.parse({
        docId: "doc-shared-name",
        roomName: "room-one",
        initialState: { secret: "tenant-one-data" },
      }),
    });

    await service.applyDelta({
      tenantId: "tenant-one",
      actorId: "actor:one",
      id: created.row.id,
      input: CrdtDeltaApplySchema.parse({
        docId: "doc-shared-name",
        clientId: "client-one",
        lamportClock: 2,
        entries: { note: "private" },
      }),
    });

    expect(await service.getSnapshot("tenant-two", created.row.id)).toBeNull();
    expect(await service.listSnapshots("tenant-two")).toHaveLength(0);
    expect(
      await service.listDeltas("tenant-two", "doc-shared-name"),
    ).toHaveLength(0);
    const crossDelete = await service.softDeleteSnapshot({
      tenantId: "tenant-two",
      actorId: "actor:two",
      id: created.row.id,
    });
    expect(crossDelete.deleted).toBe(false);
    expect(
      await service.getSnapshot("tenant-one", created.row.id),
    ).not.toBeNull();
  });

  it("prunes expired presence cursors based on presenceTtlMs", async () => {
    const pruned = pruneExpiredPresence(
      {
        stale: {
          clientId: "stale",
          actorName: "Old Peer",
          cursorLine: 1,
          cursorCol: 0,
          lastSeenMs: 1_000,
        },
        fresh: {
          clientId: "fresh",
          actorName: "Active Peer",
          cursorLine: 4,
          cursorCol: 8,
          lastSeenMs: 25_000,
        },
      },
      32_000,
      30_000,
    );
    expect(Object.keys(pruned)).toEqual(["fresh"]);

    const { service } = makeTestService();
    const created = await service.createSnapshot({
      tenantId: "tenant-presence",
      actorId: "actor:alice",
      idempotencyKey: "idem-presence-1",
      input: CrdtSnapshotCreateSchema.parse({
        docId: "doc-presence",
        roomName: "room-presence",
        presenceTtlMs: 5_000,
      }),
      nowMs: 10_000,
    });

    await service.recordPresence({
      tenantId: "tenant-presence",
      actorId: "actor:alice",
      id: created.row.id,
      input: PresenceHeartbeatSchema.parse({
        docId: "doc-presence",
        clientId: "client-alice",
        actorName: "Alice",
        cursorLine: 2,
        cursorCol: 5,
      }),
      nowMs: 10_000,
    });

    const afterExpiry = await service.recordPresence({
      tenantId: "tenant-presence",
      actorId: "actor:bob",
      id: created.row.id,
      input: PresenceHeartbeatSchema.parse({
        docId: "doc-presence",
        clientId: "client-bob",
        actorName: "Bob",
        cursorLine: 7,
        cursorCol: 12,
        selection: { startLine: 7, startCol: 0, endLine: 7, endCol: 12 },
      }),
      nowMs: 20_000,
    });

    expect(afterExpiry.prunedCount).toBe(1);
    expect(Object.keys(afterExpiry.activePeers)).toEqual(["client-bob"]);
  });

  it("streams valid SSE payloads and supports soft delete", async () => {
    const { service } = makeTestService();
    const created = await service.createSnapshot({
      tenantId: "tenant-sse",
      actorId: "actor:alice",
      idempotencyKey: "idem-sse-1",
      input: CrdtSnapshotCreateSchema.parse({
        docId: "doc-sse",
        roomName: "room-sse",
      }),
    });

    const sse = await service.streamSse("tenant-sse", created.row.id);
    expect(sse).toContain(`event: ${F22_CLOUD_EVENT_TYPE}`);
    expect(sse).toContain(created.row.id);
    expect(sse).toContain("doc-sse");

    const missingSse = await service.streamSse("tenant-other", created.row.id);
    expect(missingSse).toContain("event: crdt.not_found");

    const del = await service.softDeleteSnapshot({
      tenantId: "tenant-sse",
      actorId: "actor:alice",
      id: created.row.id,
    });
    expect(del).toEqual({ deleted: true });
    expect(await service.getSnapshot("tenant-sse", created.row.id)).toBeNull();
  });
});
