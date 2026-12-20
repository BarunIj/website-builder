import * as schema from "../../../src/db/prod_schema";
import {
  type DesktopConflictRow,
  DrizzleDesktopConflictRepository,
  DrizzleFeatureStateRepository,
  type FeatureStateRow,
  type FeatureStateTable,
  type ProdDb,
} from "../../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  TenantCircuitBreaker,
} from "../../../src/server/prod/runtime_primitives";
import {
  buildDesktopIpcUri,
  resolveDeltaConflict,
} from "./standalone_desktop_application_adapter";
import {
  DesktopSyncCreateSchema,
  DesktopSyncPatchSchema,
  F39_CLOUD_EVENT_TYPE,
  F39_CONTRACT,
  F39_FEATURE_ID,
  ReconcileDeltaSchema,
} from "./standalone_desktop_application_schema";

export interface CreateSyncStateResult {
  row: FeatureStateRow;
  deduplicated: boolean;
  event: CloudEventEnvelope;
}

export interface ReconcileDeltaResult {
  resolution: string;
  diffSha256: string;
  conflictRecorded: boolean;
  ipcUri: string;
  conflict: DesktopConflictRow | null;
}

export class StandaloneDesktopAppService {
  private readonly syncRepo: DrizzleFeatureStateRepository;
  private readonly conflictRepo: DrizzleDesktopConflictRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;

  constructor(params: { db: ProdDb; circuitBreaker?: TenantCircuitBreaker }) {
    this.syncRepo = new DrizzleFeatureStateRepository(
      params.db,
      schema.websiteBuilderDesktopSyncStateF39 as unknown as FeatureStateTable,
    );
    this.conflictRepo = new DrizzleDesktopConflictRepository(params.db);
    this.circuitBreaker =
      params.circuitBreaker ?? new TenantCircuitBreaker(5, 30_000, 30_000);
  }

  createSyncState(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: unknown,
  ): CreateSyncStateResult {
    const input = DesktopSyncCreateSchema.parse(rawInput);

    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error(`CIRCUIT_BREAKER_OPEN: tenant ${tenantId}`);
    }

    try {
      const { row, deduplicated } = this.syncRepo.create({
        tenantId,
        idempotencyKey,
        status: "active",
        payload: {
          featureId: F39_FEATURE_ID,
          contract: F39_CONTRACT,
          actorId,
          deviceId: input.deviceId,
          osPlatform: input.osPlatform,
          airGappedMode: input.airGappedMode,
          localSeq: input.localSeq,
          keychainBackend: input.keychainBackend,
          ipcUri: buildDesktopIpcUri("sync_state_init", {
            deviceId: input.deviceId,
          }),
        },
      });

      this.circuitBreaker.recordSuccess(tenantId);

      const event = buildCloudEvent({
        type: F39_CLOUD_EVENT_TYPE,
        source: "/apps/desktop/standalone_desktop_application",
        subject: row.id,
        data: {
          id: row.id,
          tenantId: row.tenantId,
          actorId,
          featureId: F39_FEATURE_ID,
          contract: F39_CONTRACT,
          deviceId: input.deviceId,
          osPlatform: input.osPlatform,
          status: row.status,
          version: row.version,
          deduplicated,
          auditChecksum: row.auditChecksum,
        },
      });

      return { row, deduplicated, event };
    } catch (err) {
      this.circuitBreaker.recordFailure(tenantId);
      throw err;
    }
  }

  listSyncStates(tenantId: string, limit?: number): FeatureStateRow[] {
    return this.syncRepo.listByTenant(tenantId, limit);
  }

  getSyncState(tenantId: string, id: string): FeatureStateRow | null {
    return this.syncRepo.findById(tenantId, id);
  }

  updateSyncState(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): FeatureStateRow | null {
    const input = DesktopSyncPatchSchema.parse(rawInput);

    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error(`CIRCUIT_BREAKER_OPEN: tenant ${tenantId}`);
    }

    const existing = this.syncRepo.findById(tenantId, id);
    if (!existing) {
      return null;
    }

    const prevPayload = JSON.parse(existing.payloadJson) as Record<
      string,
      unknown
    >;
    const nextPayload = {
      ...prevPayload,
      updatedBy: actorId,
      ...(input.localSeq !== undefined ? { localSeq: input.localSeq } : {}),
      ...(input.airGappedMode !== undefined
        ? { airGappedMode: input.airGappedMode }
        : {}),
    };

    try {
      const updated = this.syncRepo.updateWithOptimisticLock({
        tenantId,
        id,
        expectedVersion: input.expectedVersion,
        status: input.status,
        payload: nextPayload,
      });
      this.circuitBreaker.recordSuccess(tenantId);
      return updated;
    } catch (err) {
      this.circuitBreaker.recordFailure(tenantId);
      throw err;
    }
  }

  softDeleteSyncState(tenantId: string, actorId: string, id: string): boolean {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error(`CIRCUIT_BREAKER_OPEN: tenant ${tenantId}`);
    }

    try {
      const deleted = this.syncRepo.softDelete({ tenantId, id });
      if (deleted) {
        this.circuitBreaker.recordSuccess(tenantId);
      }
      void actorId;
      return deleted;
    } catch (err) {
      this.circuitBreaker.recordFailure(tenantId);
      throw err;
    }
  }

  reconcileDelta(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
  ): ReconcileDeltaResult {
    const input = ReconcileDeltaSchema.parse(rawInput);

    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error(`CIRCUIT_BREAKER_OPEN: tenant ${tenantId}`);
    }

    const syncState = this.syncRepo.findById(tenantId, input.syncStateId);
    if (!syncState) {
      throw new Error(`SYNC_STATE_NOT_FOUND: ${input.syncStateId}`);
    }

    try {
      const resolved = resolveDeltaConflict({
        deviceId: input.deviceId,
        entityPath: input.entityPath,
        localSeq: input.localSeq,
        remoteSeq: input.remoteSeq,
        strategy: input.strategy,
      });

      let conflict: DesktopConflictRow | null = null;
      let conflictRecorded = false;

      if (resolved.hasConflict) {
        conflict = this.conflictRepo.record({
          tenantId,
          deviceId: input.deviceId,
          entityPath: input.entityPath,
          localSeq: input.localSeq,
          remoteSeq: input.remoteSeq,
          resolution: resolved.resolution,
          diffSha256: resolved.diffSha256,
        });
        conflictRecorded = true;
      }

      const ipcUri = buildDesktopIpcUri("reconcile_delta", {
        deviceId: input.deviceId,
        actorId,
      });

      this.circuitBreaker.recordSuccess(tenantId);

      return {
        resolution: resolved.resolution,
        diffSha256: resolved.diffSha256,
        conflictRecorded,
        ipcUri,
        conflict,
      };
    } catch (err) {
      this.circuitBreaker.recordFailure(tenantId);
      throw err;
    }
  }

  listConflicts(
    tenantId: string,
    deviceId: string,
    limit?: number,
  ): DesktopConflictRow[] {
    return this.conflictRepo.listByDevice(tenantId, deviceId, limit);
  }
}
