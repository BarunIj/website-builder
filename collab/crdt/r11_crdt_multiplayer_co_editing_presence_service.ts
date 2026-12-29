import { websiteBuilderCollabCrdtSnapshotsF22 } from "../../src/db/prod_schema";
import {
  type CrdtDeltaRow,
  DrizzleCrdtDeltaRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type FeatureStateRow,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  type LwwStateMap,
  mergeLwwState,
  type PresencePeer,
  pruneExpiredPresence,
  type VectorClock,
} from "./r11_crdt_multiplayer_co_editing_presence_adapter";
import {
  type CrdtDeltaApplyInput,
  type CrdtSnapshotCreateInput,
  type CrdtSnapshotPatchInput,
  F22_CLOUD_EVENT_TYPE,
  F22_CONTRACT,
  F22_FEATURE_ID,
  F22_OWNER_ID,
  type PresenceHeartbeatInput,
} from "./r11_crdt_multiplayer_co_editing_presence_schema";

type FeatureStateTableArg = ConstructorParameters<
  typeof DrizzleFeatureStateRepository
>[1];

export class OptimisticLockConflictError extends OptimisticLockError {
  readonly statusCode = 409;

  constructor(expectedVersion: number, actualVersion: number) {
    super(expectedVersion, actualVersion);
    this.name = "OptimisticLockConflictError";
  }
}

export class CrdtSnapshotNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = "SNAPSHOT_NOT_FOUND";

  constructor(tenantId: string, id: string) {
    super(`CRDT snapshot ${id} not found for tenant ${tenantId}`);
    this.name = "CrdtSnapshotNotFoundError";
  }
}

export interface CrdtSnapshotPayload {
  featureId: typeof F22_FEATURE_ID;
  ownerId: typeof F22_OWNER_ID;
  contract: typeof F22_CONTRACT;
  docId: string;
  roomName: string;
  maxEditors: number;
  presenceTtlMs: number;
  lwwState: LwwStateMap;
  vectorClock: VectorClock;
  snapshotSha256: string;
  activePeers: Record<string, PresencePeer>;
  lamportClock: number;
  deltaCount: number;
  updatedBy?: string;
}

export interface CreateSnapshotResult {
  row: FeatureStateRow;
  deduplicated: boolean;
  event: CloudEventEnvelope<Record<string, unknown>>;
}

export interface ApplyDeltaResult {
  row: FeatureStateRow;
  delta: CrdtDeltaRow;
  merged: LwwStateMap;
  vectorClock: VectorClock;
  snapshotSha256: string;
  event: CloudEventEnvelope<Record<string, unknown>>;
}

export interface RecordPresenceResult {
  row: FeatureStateRow;
  activePeers: Record<string, PresencePeer>;
  prunedCount: number;
}

export interface R11CrdtMultiplayerServiceOptions {
  db: ProdDb;
  circuitBreaker?: TenantCircuitBreaker;
}

function parseSnapshotPayload(row: FeatureStateRow): CrdtSnapshotPayload {
  const raw = JSON.parse(row.payloadJson) as Record<string, unknown>;
  return {
    featureId: F22_FEATURE_ID,
    ownerId: F22_OWNER_ID,
    contract: F22_CONTRACT,
    docId: String(raw.docId ?? ""),
    roomName: String(raw.roomName ?? ""),
    maxEditors: Number(raw.maxEditors ?? 25),
    presenceTtlMs: Number(raw.presenceTtlMs ?? 30_000),
    lwwState: (raw.lwwState as LwwStateMap | undefined) ?? {},
    vectorClock: (raw.vectorClock as VectorClock | undefined) ?? {},
    snapshotSha256: String(raw.snapshotSha256 ?? ""),
    activePeers:
      (raw.activePeers as Record<string, PresencePeer> | undefined) ?? {},
    lamportClock: Number(raw.lamportClock ?? 0),
    deltaCount: Number(raw.deltaCount ?? 0),
    updatedBy: typeof raw.updatedBy === "string" ? raw.updatedBy : undefined,
  };
}

export class R11CrdtMultiplayerService {
  private readonly snapshots: DrizzleFeatureStateRepository;
  private readonly deltas: DrizzleCrdtDeltaRepository;
  private readonly usageLedger: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker?: TenantCircuitBreaker;

  constructor(opts: R11CrdtMultiplayerServiceOptions) {
    this.snapshots = new DrizzleFeatureStateRepository(
      opts.db,
      websiteBuilderCollabCrdtSnapshotsF22 as unknown as FeatureStateTableArg,
    );
    this.deltas = new DrizzleCrdtDeltaRepository(opts.db);
    this.usageLedger = new DrizzleUsageLedgerRepository(opts.db);
    this.circuitBreaker = opts.circuitBreaker;
  }

  async createSnapshot(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: CrdtSnapshotCreateInput;
    nowMs?: number;
  }): Promise<CreateSnapshotResult> {
    const startNs = process.hrtime.bigint();
    const { tenantId, actorId, idempotencyKey, input, nowMs } = params;

    const initialMerge = mergeLwwState({}, input.initialState, 1, actorId);
    const payload: CrdtSnapshotPayload = {
      featureId: F22_FEATURE_ID,
      ownerId: F22_OWNER_ID,
      contract: F22_CONTRACT,
      docId: input.docId,
      roomName: input.roomName,
      maxEditors: input.maxEditors,
      presenceTtlMs: input.presenceTtlMs,
      lwwState: initialMerge.merged,
      vectorClock: initialMerge.vectorClock,
      snapshotSha256: initialMerge.snapshotSha256,
      activePeers: {},
      lamportClock: 1,
      deltaCount: 0,
      updatedBy: actorId,
    };

    const status = this.circuitBreaker?.isOpen(tenantId)
      ? "degraded"
      : "active";

    const { row, deduplicated } = this.snapshots.create({
      tenantId,
      idempotencyKey,
      status,
      payload,
      nowMs,
    });

    const event = buildCloudEvent({
      type: F22_CLOUD_EVENT_TYPE,
      source: `atelier/${F22_FEATURE_ID.toLowerCase()}`,
      subject: row.id,
      nowMs,
      data: {
        tenantId,
        actorId,
        featureId: F22_FEATURE_ID,
        contract: F22_CONTRACT,
        docId: input.docId,
        roomName: input.roomName,
        snapshotSha256: initialMerge.snapshotSha256,
        deduplicated,
        status: row.status,
      },
    });

    const latencyMs = Math.max(
      1,
      Math.round(Number(process.hrtime.bigint() - startNs) / 1_000_000),
    );
    this.usageLedger.record({
      tenantId,
      actorId,
      featureId: F22_FEATURE_ID,
      operation: "crdt.snapshot.create",
      units: 1,
      latencyMs,
      statusCode: deduplicated ? 200 : 201,
      nowMs,
    });

    return { row, deduplicated, event };
  }

  async getSnapshot(
    tenantId: string,
    id: string,
  ): Promise<FeatureStateRow | null> {
    return this.snapshots.findById(tenantId, id);
  }

  async listSnapshots(
    tenantId: string,
    limit = 50,
  ): Promise<FeatureStateRow[]> {
    return this.snapshots.listByTenant(tenantId, limit);
  }

  async updateSnapshot(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: CrdtSnapshotPatchInput;
    nowMs?: number;
  }): Promise<FeatureStateRow> {
    const { tenantId, actorId, id, input, nowMs } = params;
    const existing = this.snapshots.findById(tenantId, id);
    if (!existing) {
      throw new CrdtSnapshotNotFoundError(tenantId, id);
    }

    if (existing.version !== input.expectedVersion) {
      throw new OptimisticLockConflictError(
        input.expectedVersion,
        existing.version,
      );
    }

    const currentPayload = parseSnapshotPayload(existing);
    const nextPayload: CrdtSnapshotPayload = {
      ...currentPayload,
      roomName: input.roomName ?? currentPayload.roomName,
      maxEditors: input.maxEditors ?? currentPayload.maxEditors,
      updatedBy: actorId,
    };

    try {
      const updated = this.snapshots.updateWithOptimisticLock({
        tenantId,
        id,
        expectedVersion: input.expectedVersion,
        status: input.status ?? existing.status,
        payload: nextPayload,
        nowMs,
      });
      if (!updated) {
        throw new CrdtSnapshotNotFoundError(tenantId, id);
      }
      return updated;
    } catch (error) {
      if (error instanceof OptimisticLockError) {
        throw new OptimisticLockConflictError(
          error.expectedVersion,
          error.actualVersion,
        );
      }
      throw error;
    }
  }

  async softDeleteSnapshot(params: {
    tenantId: string;
    actorId: string;
    id: string;
    nowMs?: number;
  }): Promise<{ deleted: boolean }> {
    const { tenantId, actorId, id, nowMs } = params;
    const deleted = this.snapshots.softDelete({ tenantId, id, nowMs });

    this.usageLedger.record({
      tenantId,
      actorId,
      featureId: F22_FEATURE_ID,
      operation: "crdt.snapshot.delete",
      units: 1,
      latencyMs: 1,
      statusCode: deleted ? 200 : 404,
      nowMs,
    });

    return { deleted };
  }

  async applyDelta(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: CrdtDeltaApplyInput;
    nowMs?: number;
  }): Promise<ApplyDeltaResult> {
    const startNs = process.hrtime.bigint();
    const { tenantId, actorId, id, input, nowMs } = params;

    const existing = this.snapshots.findById(tenantId, id);
    if (!existing) {
      throw new CrdtSnapshotNotFoundError(tenantId, id);
    }

    const currentPayload = parseSnapshotPayload(existing);
    const { merged, vectorClock, snapshotSha256 } = mergeLwwState(
      currentPayload.lwwState,
      input.entries,
      input.lamportClock,
      input.clientId,
    );

    const delta = this.deltas.appendDelta({
      tenantId,
      docId: input.docId,
      clientId: input.clientId,
      lamportClock: input.lamportClock,
      vectorClock,
      delta: input.entries,
      nowMs,
    });

    const nextPayload: CrdtSnapshotPayload = {
      ...currentPayload,
      lwwState: merged,
      vectorClock,
      snapshotSha256,
      lamportClock: Math.max(currentPayload.lamportClock, input.lamportClock),
      deltaCount: currentPayload.deltaCount + 1,
      updatedBy: actorId,
    };

    let updated: FeatureStateRow | null;
    try {
      updated = this.snapshots.updateWithOptimisticLock({
        tenantId,
        id,
        expectedVersion: existing.version,
        payload: nextPayload,
        nowMs,
      });
    } catch (error) {
      if (error instanceof OptimisticLockError) {
        throw new OptimisticLockConflictError(
          error.expectedVersion,
          error.actualVersion,
        );
      }
      throw error;
    }

    if (!updated) {
      throw new CrdtSnapshotNotFoundError(tenantId, id);
    }

    const event = buildCloudEvent({
      type: F22_CLOUD_EVENT_TYPE,
      source: `atelier/${F22_FEATURE_ID.toLowerCase()}`,
      subject: updated.id,
      nowMs,
      data: {
        tenantId,
        actorId,
        featureId: F22_FEATURE_ID,
        contract: F22_CONTRACT,
        docId: input.docId,
        deltaId: delta.id,
        clientId: input.clientId,
        lamportClock: input.lamportClock,
        vectorClock,
        snapshotSha256,
        version: updated.version,
      },
    });

    const latencyMs = Math.max(
      1,
      Math.round(Number(process.hrtime.bigint() - startNs) / 1_000_000),
    );
    this.usageLedger.record({
      tenantId,
      actorId,
      featureId: F22_FEATURE_ID,
      operation: "crdt.delta.apply",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs,
    });

    return {
      row: updated,
      delta,
      merged,
      vectorClock,
      snapshotSha256,
      event,
    };
  }

  async listDeltas(
    tenantId: string,
    docId: string,
    limit = 500,
  ): Promise<CrdtDeltaRow[]> {
    return this.deltas.listByDoc(tenantId, docId, limit);
  }

  async recordPresence(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: PresenceHeartbeatInput;
    nowMs?: number;
  }): Promise<RecordPresenceResult> {
    const { tenantId, actorId, id, input, nowMs } = params;
    const now = nowMs ?? Date.now();

    const existing = this.snapshots.findById(tenantId, id);
    if (!existing) {
      throw new CrdtSnapshotNotFoundError(tenantId, id);
    }

    const currentPayload = parseSnapshotPayload(existing);
    const peerEntry: PresencePeer = {
      clientId: input.clientId,
      actorName: input.actorName,
      cursorLine: input.cursorLine,
      cursorCol: input.cursorCol,
      lastSeenMs: now,
      ...(input.selection ? { selection: input.selection } : {}),
    };

    const withNewPeer: Record<string, PresencePeer> = {
      ...currentPayload.activePeers,
      [input.clientId]: peerEntry,
    };
    const activePeers = pruneExpiredPresence(
      withNewPeer,
      now,
      currentPayload.presenceTtlMs,
    );
    const prunedCount =
      Object.keys(withNewPeer).length - Object.keys(activePeers).length;

    const nextPayload: CrdtSnapshotPayload = {
      ...currentPayload,
      activePeers,
      updatedBy: actorId,
    };

    let updated: FeatureStateRow | null;
    try {
      updated = this.snapshots.updateWithOptimisticLock({
        tenantId,
        id,
        expectedVersion: existing.version,
        payload: nextPayload,
        nowMs: now,
      });
    } catch (error) {
      if (error instanceof OptimisticLockError) {
        throw new OptimisticLockConflictError(
          error.expectedVersion,
          error.actualVersion,
        );
      }
      throw error;
    }

    if (!updated) {
      throw new CrdtSnapshotNotFoundError(tenantId, id);
    }

    return { row: updated, activePeers, prunedCount };
  }

  async streamSse(tenantId: string, id: string): Promise<string> {
    const row = this.snapshots.findById(tenantId, id);
    if (!row) {
      return formatSseStream([
        {
          id: `${id}:missing`,
          event: "crdt.not_found",
          data: { tenantId, id, featureId: F22_FEATURE_ID },
        },
      ]);
    }

    const payload = parseSnapshotPayload(row);
    const event = buildCloudEvent({
      type: F22_CLOUD_EVENT_TYPE,
      source: `atelier/${F22_FEATURE_ID.toLowerCase()}`,
      subject: row.id,
      data: {
        tenantId,
        featureId: F22_FEATURE_ID,
        contract: F22_CONTRACT,
        docId: payload.docId,
        roomName: payload.roomName,
        version: row.version,
        lamportClock: payload.lamportClock,
        deltaCount: payload.deltaCount,
        snapshotSha256: payload.snapshotSha256,
        activePeerCount: Object.keys(payload.activePeers).length,
      },
    });

    return formatSseStream([
      {
        id: row.id,
        event: F22_CLOUD_EVENT_TYPE,
        data: event,
      },
    ]);
  }
}
