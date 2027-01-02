import {
  DrizzleBackupSnapshotRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type BackupSnapshotRow,
  type FeatureStateRow,
  OptimisticLockError,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  F17_CONTRACT,
  buildBackupManifest,
  buildPartitionName,
  computeTenantShard,
  formatTimeBucket,
  generatePartitionDdl,
  verifyBackupManifest,
} from "./postgres_object_store_partitioning_backup_adapter";
import {
  CLOUD_EVENT_TYPE_F17,
  FEATURE_ID_F17,
  PartitionCatalogCreateSchema,
  PartitionCatalogPatchSchema,
  PartitionRouteQuerySchema,
  type PartitionCatalogCreateInput,
  type PartitionCatalogPatchInput,
  type PartitionRouteQueryInput,
} from "./postgres_object_store_partitioning_backup_schema";

export interface F17CreateResult {
  row: FeatureStateRow;
  snapshot: BackupSnapshotRow | null;
  deduplicated: boolean;
  degraded: boolean;
  event: CloudEventEnvelope;
  latencyMs: number;
}

export interface F17RouteResult {
  contract: typeof F17_CONTRACT;
  shardIndex: number;
  bucketRange: string;
  partitionName: string;
  ddl: string;
  latencyMs: number;
}

export class PostgresObjectStorePartitioningBackupService {
  private readonly backupSnapshots: DrizzleBackupSnapshotRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    opts: {
      backupSnapshots: DrizzleBackupSnapshotRepository;
      breaker?: TenantCircuitBreaker;
    },
  ) {
    this.backupSnapshots = opts.backupSnapshots;
    this.breaker = opts.breaker ?? new TenantCircuitBreaker();
  }

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: PartitionCatalogCreateInput;
  }): F17CreateResult {
    const startMs = performance.now();
    const parsed = PartitionCatalogCreateSchema.parse(params.input);

    const shardIndex = computeTenantShard(params.tenantId, parsed.shardCount);
    const bucket = formatTimeBucket(
      parsed.timestampIso,
      parsed.rangeGranularity,
    );
    const partitionName = buildPartitionName(
      parsed.tableName,
      shardIndex,
      bucket.bucketKey,
    );
    const ddl = generatePartitionDdl({
      tableName: parsed.tableName,
      partitionName,
      shardIndex,
      shardCount: parsed.shardCount,
      rangeStart: bucket.rangeStart,
      rangeEnd: bucket.rangeEnd,
      granularity: parsed.rangeGranularity,
    });

    const storageUri = `${parsed.objectStoreBucket.replace(/\/+$/, "")}/${params.tenantId}/${parsed.tableName}/${partitionName}.parquet`;
    const isDegraded =
      Boolean(parsed.simulateDegraded) || this.breaker.isOpen(params.tenantId);

    let snapshot: BackupSnapshotRow | null = null;
    let manifestSha256: string | null = null;
    let manifestVerified = false;

    if (isDegraded) {
      this.breaker.recordFailure(params.tenantId);
    } else {
      const built = buildBackupManifest({
        tenantId: params.tenantId,
        tableName: parsed.tableName,
        partitionName,
        shardIndex,
        bucketRange: bucket.bucketRange,
        storageUri,
        rowCount: parsed.rowCountEstimate,
        sizeBytes: parsed.sizeBytesEstimate,
      });
      manifestSha256 = built.manifestSha256;
      manifestVerified = verifyBackupManifest(
        built.manifest,
        built.manifestSha256,
      );
      snapshot = this.backupSnapshots.createSnapshot({
        tenantId: params.tenantId,
        partitionName,
        shardIndex,
        bucketRange: bucket.bucketRange,
        storageUri,
        manifestSha256: built.manifestSha256,
        rowCount: parsed.rowCountEstimate,
        sizeBytes: parsed.sizeBytesEstimate,
        // The compatibility planner verifies metadata only. A verified backup requires object read-back.
        status: manifestVerified ? "planned" : "degraded_fallback",
      });
      this.breaker.recordSuccess(params.tenantId);
    }

    const status = isDegraded ? "degraded_fallback" : "planned";
    const payload = {
      featureId: FEATURE_ID_F17,
      contract: F17_CONTRACT,
      actorId: params.actorId,
      tableName: parsed.tableName,
      shardIndex,
      shardCount: parsed.shardCount,
      rangeGranularity: parsed.rangeGranularity,
      bucketRange: bucket.bucketRange,
      partitionName,
      ddl,
      retentionDays: parsed.retentionDays,
      objectStoreBucket: parsed.objectStoreBucket,
      storageUri,
      manifestSha256,
      manifestVerified,
      snapshotId: snapshot?.id ?? null,
      rowCountEstimate: parsed.rowCountEstimate,
      sizeBytesEstimate: parsed.sizeBytesEstimate,
      degraded: isDegraded,
    };

    const created = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload,
    });

    if (!created.deduplicated) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: FEATURE_ID_F17,
        latencyMs: 1,
        statusCode: 201,
        operation: "partition_catalog.create",
        units: isDegraded ? 0 : 1,
      });
    }

    const event = buildCloudEvent({
      type: CLOUD_EVENT_TYPE_F17,
      source: `/r36/f17/${FEATURE_ID_F17.toLowerCase()}`,
      subject: created.row.id,
      data: {
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: FEATURE_ID_F17,
        contract: F17_CONTRACT,
        action: isDegraded ? "degraded_fallback" : "created",
        partitionName,
        shardIndex,
        bucketRange: bucket.bucketRange,
        manifestSha256,
        deduplicated: created.deduplicated,
      },
    });

    const latencyMs = Number((performance.now() - startMs).toFixed(3));
    return {
      row: created.row,
      snapshot,
      deduplicated: created.deduplicated,
      degraded: isDegraded,
      event,
      latencyMs,
    };
  }

  routePartition(params: {
    tenantId: string;
    actorId: string;
    input: PartitionRouteQueryInput;
  }): F17RouteResult {
    const startMs = performance.now();
    const parsed = PartitionRouteQuerySchema.parse(params.input);

    const shardIndex = computeTenantShard(parsed.tenantKey, parsed.shardCount);
    const bucket = formatTimeBucket(
      parsed.timestampIso,
      parsed.rangeGranularity,
    );
    const partitionName = buildPartitionName(
      parsed.tableName,
      shardIndex,
      bucket.bucketKey,
    );
    const ddl = generatePartitionDdl({
      tableName: parsed.tableName,
      partitionName,
      shardIndex,
      shardCount: parsed.shardCount,
      rangeStart: bucket.rangeStart,
      rangeEnd: bucket.rangeEnd,
      granularity: parsed.rangeGranularity,
    });

    const latencyMs = Number((performance.now() - startMs).toFixed(3));
    return {
      contract: F17_CONTRACT,
      shardIndex,
      bucketRange: bucket.bucketRange,
      partitionName,
      ddl,
      latencyMs,
    };
  }

  listSnapshots(tenantId: string, limit?: number): BackupSnapshotRow[] {
    return this.backupSnapshots.listByTenant(tenantId, limit);
  }

  list(tenantId: string): FeatureStateRow[] {
    return this.repo.listByTenant(tenantId);
  }

  getById(tenantId: string, id: string): FeatureStateRow | null {
    return this.repo.findById(tenantId, id);
  }

  findOwnerTenantById(id: string): string | null {
    return this.repo.findOwnerTenantById(id);
  }

  update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: PartitionCatalogPatchInput;
  }): { row: FeatureStateRow; event: CloudEventEnvelope } {
    const parsed = PartitionCatalogPatchSchema.parse(params.input);
    const existing = this.repo.findById(params.tenantId, params.id);
    if (!existing) {
      throw new Error(`Partition catalog entry not found: ${params.id}`);
    }

    const rawPayload: unknown = JSON.parse(existing.payloadJson);
    const existingPayload = (
      typeof rawPayload === "string" ? JSON.parse(rawPayload) : rawPayload
    ) as Record<string, unknown>;

    const nextPayload = {
      ...existingPayload,
      actorId: params.actorId,
      retentionDays: parsed.retentionDays ?? existingPayload.retentionDays,
      updatedAtIso: new Date().toISOString(),
    };
    const nextStatus = parsed.status ?? existing.status;

    const updatedRow = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: parsed.expectedVersion,
      status: nextStatus,
      payload: nextPayload,
    });

    if (!updatedRow) {
      throw new Error(`Partition catalog ${params.id} update failed.`);
    }
    const row = updatedRow;
    const event = buildCloudEvent({
      type: CLOUD_EVENT_TYPE_F17,
      source: `/r36/f17/${FEATURE_ID_F17.toLowerCase()}`,
      subject: row.id,
      data: {
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: FEATURE_ID_F17,
        contract: F17_CONTRACT,
        action: "updated",
        version: row.version,
        status: nextStatus,
      },
    });

    return { row, event };
  }

  softDelete(params: { tenantId: string; actorId: string; id: string }): {
    deleted: boolean;
    event: CloudEventEnvelope;
  } {
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    const event = buildCloudEvent({
      type: CLOUD_EVENT_TYPE_F17,
      source: `/r36/f17/${FEATURE_ID_F17.toLowerCase()}`,
      subject: params.id,
      data: {
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: FEATURE_ID_F17,
        contract: F17_CONTRACT,
        action: "soft_deleted",
        deleted,
      },
    });
    return { deleted, event };
  }

  streamSse(tenantId: string, id: string): string {
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      return formatSseStream([
        {
          id,
          event: CLOUD_EVENT_TYPE_F17,
          data: {
            tenantId,
            featureId: FEATURE_ID_F17,
            contract: F17_CONTRACT,
            status: "not_found",
          },
        },
      ]);
    }
    return formatSseStream([
      {
        id: row.id,
        event: CLOUD_EVENT_TYPE_F17,
        data: {
          tenantId,
          featureId: FEATURE_ID_F17,
          contract: F17_CONTRACT,
          status: row.status,
          version: row.version,
          payload: JSON.parse(row.payloadJson) as Record<string, unknown>,
        },
      },
    ]);
  }
}

export { OptimisticLockError };
