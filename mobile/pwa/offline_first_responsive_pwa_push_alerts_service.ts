import * as schema from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleOfflineMutationRepository,
  OptimisticLockError,
  type FeatureStateRow,
  type OfflineMutationRow,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  TenantCircuitBreaker,
  sha256Checksum,
  type CloudEventEnvelope,
} from "../../src/server/prod/runtime_primitives";
import {
  buildWebAppManifest,
  computeOfflineMutationChecksum,
  scoreLighthousePwaReadiness,
} from "./offline_first_responsive_pwa_push_alerts_adapter";
import {
  EnqueueOfflineMutationSchema,
  F34_CLOUD_EVENT_TYPE,
  F34_CONTRACT,
  F34_FEATURE_ID,
  PwaCursorCreateSchema,
  PwaCursorPatchSchema,
  SyncCursorSchema,
  type EnqueueOfflineMutationInput,
  type PwaCursorCreateInput,
  type PwaCursorPatchInput,
} from "./offline_first_responsive_pwa_push_alerts_schema";

export class OfflineFirstResponsivePwaPushAlertsService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly mutationsRepo: DrizzleOfflineMutationRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;

  constructor(params: { db: ProdDb; circuitBreaker?: TenantCircuitBreaker }) {
    this.repo = new DrizzleFeatureStateRepository(
      params.db,
      schema.websiteBuilderMobileSyncCursorsF34 as never,
    );
    this.mutationsRepo = new DrizzleOfflineMutationRepository(params.db);
    this.circuitBreaker = params.circuitBreaker ?? new TenantCircuitBreaker();
  }

  createCursor(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: PwaCursorCreateInput,
  ): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
  } {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error("CIRCUIT_BREAKER_OPEN");
    }
    const parsed = PwaCursorCreateSchema.parse(rawInput);
    const manifest = buildWebAppManifest({
      appName: parsed.appName,
      startUrl: parsed.startUrl,
      themeColor: parsed.themeColor,
      cacheStrategy: parsed.cacheStrategy,
    });
    const lighthouse = scoreLighthousePwaReadiness({
      manifest,
      serviceWorkerScope: manifest.scope,
      cacheStrategy: parsed.cacheStrategy,
    });
    const configChecksum = sha256Checksum({
      deviceId: parsed.deviceId,
      appName: parsed.appName,
      startUrl: parsed.startUrl,
      themeColor: parsed.themeColor,
      cacheStrategy: parsed.cacheStrategy,
    });

    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey,
      status: "active",
      payload: {
        featureId: F34_FEATURE_ID,
        contract: F34_CONTRACT,
        actorId,
        ...parsed,
        manifest,
        lighthouseScore: lighthouse.score,
        installable: lighthouse.installable,
        configChecksum,
      },
    });
    this.circuitBreaker.recordSuccess(tenantId);

    const event = buildCloudEvent({
      type: F34_CLOUD_EVENT_TYPE,
      source: `/tenants/${tenantId}/mobile/pwa`,
      subject: row.id,
      data: {
        action: "pwa_cursor.created",
        cursorId: row.id,
        deviceId: parsed.deviceId,
        cacheStrategy: parsed.cacheStrategy,
        lighthouseScore: lighthouse.score,
        deduplicated,
      },
    });

    return { row, deduplicated, event };
  }

  listCursors(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.repo.listByTenant(tenantId, limit);
  }

  getCursor(tenantId: string, id: string): FeatureStateRow | null {
    return this.repo.findById(tenantId, id);
  }

  updateCursor(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: PwaCursorPatchInput,
  ): {
    row: FeatureStateRow;
    event: CloudEventEnvelope;
  } {
    const parsed = PwaCursorPatchSchema.parse(rawInput);
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      throw new Error(`PWA cursor not found: ${id}`);
    }
    const current = JSON.parse(existing.payloadJson) as Record<string, unknown>;
    const nextCacheStrategy =
      parsed.cacheStrategy ?? (current.cacheStrategy as string);
    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: {
        ...current,
        updatedBy: actorId,
        cacheStrategy: nextCacheStrategy,
      },
    });
    if (!updated) {
      throw new OptimisticLockError(parsed.expectedVersion, existing.version);
    }

    const event = buildCloudEvent({
      type: F34_CLOUD_EVENT_TYPE,
      source: `/tenants/${tenantId}/mobile/pwa`,
      subject: updated.id,
      data: {
        action: "pwa_cursor.updated",
        cursorId: updated.id,
        status: updated.status,
        cacheStrategy: nextCacheStrategy,
        version: updated.version,
      },
    });

    return { row: updated, event };
  }

  softDeleteCursor(
    tenantId: string,
    actorId: string,
    id: string,
  ): {
    deleted: boolean;
    event?: CloudEventEnvelope;
  } {
    const deleted = this.repo.softDelete({ tenantId, id });
    if (!deleted) {
      return { deleted: false };
    }
    const event = buildCloudEvent({
      type: F34_CLOUD_EVENT_TYPE,
      source: `/tenants/${tenantId}/mobile/pwa`,
      subject: id,
      data: {
        action: "pwa_cursor.deleted",
        cursorId: id,
        actorId,
      },
    });
    return { deleted: true, event };
  }

  enqueueMutation(
    tenantId: string,
    actorId: string,
    rawInput: EnqueueOfflineMutationInput,
  ): {
    mutation: OfflineMutationRow;
    event: CloudEventEnvelope;
  } {
    const parsed = EnqueueOfflineMutationSchema.parse(rawInput);
    const cursor = this.repo.findById(tenantId, parsed.cursorId);
    if (!cursor) {
      throw new Error(`PWA cursor not found: ${parsed.cursorId}`);
    }
    const checksumSha256 = computeOfflineMutationChecksum({
      cursorId: parsed.cursorId,
      clientSeq: parsed.clientSeq,
      operation: parsed.operation,
      entityPath: parsed.entityPath,
      payload: parsed.payload,
    });
    const mutation = this.mutationsRepo.enqueue({
      tenantId,
      cursorId: parsed.cursorId,
      clientSeq: parsed.clientSeq,
      operation: parsed.operation,
      entityPath: parsed.entityPath,
      payload: parsed.payload,
      syncStatus: "pending",
      checksumSha256,
    });
    const event = buildCloudEvent({
      type: F34_CLOUD_EVENT_TYPE,
      source: `/tenants/${tenantId}/mobile/pwa/mutations`,
      subject: mutation.id,
      data: {
        action: "pwa_mutation.enqueued",
        mutationId: mutation.id,
        cursorId: mutation.cursorId,
        clientSeq: mutation.clientSeq,
        operation: mutation.operation,
        checksumSha256,
        actorId,
      },
    });
    return { mutation, event };
  }

  syncPendingMutations(
    tenantId: string,
    cursorId: string,
  ): {
    cursorId: string;
    syncedCount: number;
    totalCount: number;
    mutations: OfflineMutationRow[];
  } {
    const parsed = SyncCursorSchema.parse({ cursorId });
    const cursor = this.repo.findById(tenantId, parsed.cursorId);
    if (!cursor) {
      throw new Error(`PWA cursor not found: ${parsed.cursorId}`);
    }
    const rows = this.mutationsRepo.listByCursor(tenantId, parsed.cursorId);
    let syncedCount = 0;
    const syncedRows: OfflineMutationRow[] = [];

    for (const row of rows) {
      if (row.syncStatus === "pending") {
        const updated = this.mutationsRepo.markSynced(tenantId, row.id);
        if (updated) {
          syncedCount += 1;
          syncedRows.push(updated);
          continue;
        }
      }
      syncedRows.push(row);
    }

    return {
      cursorId: parsed.cursorId,
      syncedCount,
      totalCount: syncedRows.length,
      mutations: syncedRows,
    };
  }

  listMutations(
    tenantId: string,
    cursorId: string,
    limit = 500,
  ): OfflineMutationRow[] {
    return this.mutationsRepo.listByCursor(tenantId, cursorId, limit);
  }
}
