import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type FeatureStateRow,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  sha256Checksum,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  type AstSyncAdapter,
  DefaultAstSyncAdapter,
} from "./ast_tagged_visual_click_to_edit_mode_adapter";
import {
  type AstClickToEditCreateInput,
  AstClickToEditCreateSchema,
  type AstClickToEditOperation,
  type AstClickToEditPatchInput,
  AstClickToEditPatchSchema,
  type AstClickToEditStatus,
  type AstClickToEditStoredPayload,
} from "./ast_tagged_visual_click_to_edit_mode_schema";

export const R36_F03_FEATURE_ID = "R36-F03" as const;
export const R36_F03_CLOUDEVENT_TYPE =
  "com.atelier.r36.ast_tagged_visual_click_to_edit_mode.v1" as const;
export const R36_F03_CLOUDEVENT_SOURCE =
  "/atelier/core/r36/ast-tagged-visual-click-to-edit-mode" as const;

export interface AstClickToEditEventData {
  action: "create" | "update" | "softDelete" | "snapshot";
  tenantId: string;
  rowId: string;
  status: string;
  version: number;
  auditChecksum: string;
  deduplicated?: boolean;
  payload?: AstClickToEditStoredPayload;
}

export interface AstClickToEditRecord {
  row: FeatureStateRow;
  payload: AstClickToEditStoredPayload;
}

export interface AstClickToEditMutationResult extends AstClickToEditRecord {
  deduplicated: boolean;
  event: CloudEventEnvelope<AstClickToEditEventData>;
}

export interface AstClickToEditListResult {
  items: AstClickToEditRecord[];
  count: number;
}

export interface AstClickToEditSoftDeleteResult {
  deleted: boolean;
  event: CloudEventEnvelope<AstClickToEditEventData> | null;
}

function canonicalizeRecord<T>(record: Record<string, T>): Record<string, T> {
  const sorted: Record<string, T> = {};
  for (const key of Object.keys(record).sort()) {
    const value = record[key];
    if (value !== undefined) {
      sorted[key] = value;
    }
  }
  return sorted;
}

function buildFallbackPayload(params: {
  tenantId: string;
  filePath: string;
  astNodeId: string;
  lamportClock: number;
  vectorClock: Record<string, number>;
  existingProps?: Record<string, string>;
  operations: readonly AstClickToEditOperation[];
  reason: string;
  nowMs: number;
}): AstClickToEditStoredPayload {
  const mergedProps: Record<string, string> = {};
  if (params.existingProps) {
    for (const key of Object.keys(params.existingProps)) {
      const value = params.existingProps[key];
      if (value !== undefined) {
        mergedProps[key] = value;
      }
    }
  }
  for (const op of params.operations) {
    mergedProps[op.prop] = op.nextValue;
  }

  const compactedProps = canonicalizeRecord(mergedProps);
  const vectorClock = canonicalizeRecord(params.vectorClock);
  const snapshotDigest = sha256Checksum({
    mode: "SES-2",
    tenantId: params.tenantId,
    filePath: params.filePath,
    astNodeId: params.astNodeId,
    lamportClock: params.lamportClock,
    vectorClock,
    compactedProps,
  });

  return {
    filePath: params.filePath,
    astNodeId: params.astNodeId,
    lamportClock: params.lamportClock,
    vectorClock,
    operations: [...params.operations],
    compactedProps,
    snapshotDigest,
    compactedCount: Object.keys(compactedProps).length,
    reconciledAt: params.nowMs,
    fallbackReason: `[SES-2] ${params.reason}`,
  };
}

function parseStoredPayload(row: FeatureStateRow): AstClickToEditStoredPayload {
  return JSON.parse(row.payloadJson) as AstClickToEditStoredPayload;
}

export class AstTaggedVisualClickToEditModeService {
  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    private readonly adapter: AstSyncAdapter = new DefaultAstSyncAdapter(),
    private readonly breaker: TenantCircuitBreaker = new TenantCircuitBreaker(),
  ) {}

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: AstClickToEditCreateInput;
    document?: import("./source_adapter").Revision;
    nowMs?: number;
  }): AstClickToEditMutationResult {
    const startedAt = Date.now();
    const now = params.nowMs ?? startedAt;
    const parsed = AstClickToEditCreateSchema.parse(params.input);

    let status: AstClickToEditStatus = "synced";
    let payload: AstClickToEditStoredPayload;

    if (this.breaker.isOpen(params.tenantId)) {
      status = "degraded_fallback";
      payload = buildFallbackPayload({
        tenantId: params.tenantId,
        filePath: parsed.filePath,
        astNodeId: parsed.astNodeId,
        lamportClock: parsed.lamportClock,
        vectorClock: parsed.vectorClock,
        operations: parsed.operations,
        reason: "circuit_breaker_open",
        nowMs: now,
      });
    } else {
      try {
        const reconciled = this.adapter.reconcile({
          tenantId: params.tenantId,
          actorId: params.actorId,
          filePath: parsed.filePath,
          astNodeId: parsed.astNodeId,
          incomingLamportClock: parsed.lamportClock,
          incomingVectorClock: parsed.vectorClock,
          operations: parsed.operations,
          simulateDegraded: parsed.simulateDegraded,
        });
        this.breaker.recordSuccess(params.tenantId);
        payload = {
          filePath: parsed.filePath,
          astNodeId: parsed.astNodeId,
          lamportClock: reconciled.lamportClock,
          vectorClock: reconciled.vectorClock,
          operations: reconciled.appliedOperations,
          compactedProps: reconciled.compactedProps,
          snapshotDigest: reconciled.snapshotDigest,
          compactedCount: reconciled.compactedCount,
          reconciledAt: now,
        };
      } catch (err) {
        this.breaker.recordFailure(params.tenantId);
        status = "degraded_fallback";
        const reason =
          err instanceof Error ? err.message : "OWN13_AST_SYNC_UNAVAILABLE";
        payload = buildFallbackPayload({
          tenantId: params.tenantId,
          filePath: parsed.filePath,
          astNodeId: parsed.astNodeId,
          lamportClock: parsed.lamportClock,
          vectorClock: parsed.vectorClock,
          operations: parsed.operations,
          reason,
          nowMs: now,
        });
      }
    }

    if (params.document) payload.document = params.document;
    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload,
      nowMs: now,
    });

    const storedPayload = deduplicated ? parseStoredPayload(row) : payload;
    const event = buildCloudEvent<AstClickToEditEventData>({
      type: R36_F03_CLOUDEVENT_TYPE,
      source: R36_F03_CLOUDEVENT_SOURCE,
      subject: `${params.tenantId}:${row.id}`,
      data: {
        action: "create",
        tenantId: params.tenantId,
        rowId: row.id,
        status: row.status,
        version: row.version,
        auditChecksum: row.auditChecksum,
        deduplicated,
        payload: storedPayload,
      },
      nowMs: now,
    });

    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R36_F03_FEATURE_ID,
      operation: "create",
      units: Math.max(1, parsed.operations.length),
      latencyMs,
      statusCode:
        row.status === "degraded_fallback" ? 206 : deduplicated ? 200 : 201,
      nowMs: now,
    });

    return {
      row,
      payload: storedPayload,
      deduplicated,
      event,
    };
  }

  list(params: {
    tenantId: string;
    actorId: string;
    limit?: number;
    nowMs?: number;
  }): AstClickToEditListResult {
    const startedAt = Date.now();
    const now = params.nowMs ?? startedAt;
    const rows = this.repo.listByTenant(params.tenantId, params.limit);
    const items: AstClickToEditRecord[] = rows.map((row) => ({
      row,
      payload: parseStoredPayload(row),
    }));

    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R36_F03_FEATURE_ID,
      operation: "list",
      units: Math.max(1, items.length),
      latencyMs,
      statusCode: 200,
      nowMs: now,
    });

    return {
      items,
      count: items.length,
    };
  }

  getById(params: {
    tenantId: string;
    actorId: string;
    id: string;
    nowMs?: number;
  }): AstClickToEditRecord | null {
    const startedAt = Date.now();
    const now = params.nowMs ?? startedAt;
    const row = this.repo.findById(params.tenantId, params.id);

    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R36_F03_FEATURE_ID,
      operation: "getById",
      units: 1,
      latencyMs,
      statusCode: row ? 200 : 404,
      nowMs: now,
    });

    if (!row) {
      return null;
    }

    return {
      row,
      payload: parseStoredPayload(row),
    };
  }

  findOwnerTenantById(id: string): string | null {
    return this.repo.findOwnerTenantById(id);
  }

  update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: AstClickToEditPatchInput;
    document?: import("./source_adapter").Revision;
    undo?: boolean;
    nowMs?: number;
  }): AstClickToEditMutationResult | null {
    const startedAt = Date.now();
    const now = params.nowMs ?? startedAt;
    const parsed = AstClickToEditPatchSchema.parse(params.input);

    const current = this.repo.findById(params.tenantId, params.id);
    if (!current) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: R36_F03_FEATURE_ID,
        operation: "update",
        units: 1,
        latencyMs,
        statusCode: 404,
        nowMs: now,
      });
      return null;
    }

    const existingPayload = parseStoredPayload(current);
    let nextStatus: AstClickToEditStatus =
      parsed.status ??
      (current.status === "compacted" || current.status === "degraded_fallback"
        ? current.status
        : "synced");
    let nextPayload: AstClickToEditStoredPayload;

    if (parsed.operations && parsed.operations.length > 0) {
      const incomingLamport =
        parsed.lamportClock ?? existingPayload.lamportClock + 1;

      if (this.breaker.isOpen(params.tenantId)) {
        nextStatus = "degraded_fallback";
        nextPayload = buildFallbackPayload({
          tenantId: params.tenantId,
          filePath: existingPayload.filePath,
          astNodeId: existingPayload.astNodeId,
          lamportClock: Math.max(
            existingPayload.lamportClock + 1,
            incomingLamport,
          ),
          vectorClock: existingPayload.vectorClock,
          existingProps: existingPayload.compactedProps,
          operations: parsed.operations,
          reason: "circuit_breaker_open",
          nowMs: now,
        });
      } else {
        try {
          const reconciled = this.adapter.reconcile({
            tenantId: params.tenantId,
            actorId: params.actorId,
            filePath: existingPayload.filePath,
            astNodeId: existingPayload.astNodeId,
            incomingLamportClock: incomingLamport,
            existingLamportClock: existingPayload.lamportClock,
            existingVectorClock: existingPayload.vectorClock,
            existingProps: existingPayload.compactedProps,
            operations: parsed.operations,
          });
          this.breaker.recordSuccess(params.tenantId);
          nextStatus = parsed.status ?? "synced";
          nextPayload = {
            filePath: existingPayload.filePath,
            astNodeId: existingPayload.astNodeId,
            lamportClock: reconciled.lamportClock,
            vectorClock: reconciled.vectorClock,
            operations: reconciled.appliedOperations,
            compactedProps: reconciled.compactedProps,
            snapshotDigest: reconciled.snapshotDigest,
            compactedCount: reconciled.compactedCount,
            reconciledAt: now,
          };
        } catch (err) {
          this.breaker.recordFailure(params.tenantId);
          nextStatus = "degraded_fallback";
          const reason =
            err instanceof Error ? err.message : "OWN13_AST_SYNC_UNAVAILABLE";
          nextPayload = buildFallbackPayload({
            tenantId: params.tenantId,
            filePath: existingPayload.filePath,
            astNodeId: existingPayload.astNodeId,
            lamportClock: Math.max(
              existingPayload.lamportClock + 1,
              incomingLamport,
            ),
            vectorClock: existingPayload.vectorClock,
            existingProps: existingPayload.compactedProps,
            operations: parsed.operations,
            reason,
            nowMs: now,
          });
        }
      }
    } else {
      const nextLamport =
        parsed.lamportClock !== undefined
          ? Math.max(existingPayload.lamportClock, parsed.lamportClock)
          : existingPayload.lamportClock;
      const compactedProps = canonicalizeRecord(existingPayload.compactedProps);
      const vectorClock = canonicalizeRecord(existingPayload.vectorClock);
      const snapshotDigest = sha256Checksum({
        tenantId: params.tenantId,
        filePath: existingPayload.filePath,
        astNodeId: existingPayload.astNodeId,
        lamportClock: nextLamport,
        vectorClock,
        compactedProps,
      });

      nextPayload = {
        ...existingPayload,
        lamportClock: nextLamport,
        vectorClock,
        compactedProps,
        snapshotDigest,
        compactedCount: Object.keys(compactedProps).length,
        reconciledAt: now,
      };
    }

    if (params.document) {
      nextPayload.document = params.document;
      if (params.undo) {
        nextPayload.compactedProps = params.document.props;
        nextPayload.operations = [];
        nextPayload.compactedCount = Object.keys(params.document.props).length;
        nextPayload.lamportClock = existingPayload.lamportClock + 1;
        nextPayload.vectorClock = {
          ...existingPayload.vectorClock,
          [params.actorId]:
            (existingPayload.vectorClock[params.actorId] ?? 0) + 1,
        };
      }
      nextPayload.snapshotDigest = sha256Checksum({
        source: params.document.digest,
        clock: nextPayload.vectorClock,
      });
    }
    let updated: FeatureStateRow | null;
    try {
      updated = this.repo.updateWithOptimisticLock({
        tenantId: params.tenantId,
        id: params.id,
        expectedVersion: parsed.expectedVersion,
        status: nextStatus,
        payload: nextPayload,
        nowMs: now,
      });
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: R36_F03_FEATURE_ID,
        operation: "update",
        units: Math.max(1, parsed.operations?.length ?? 1),
        latencyMs,
        statusCode: 409,
        nowMs: now,
      });
      throw err;
    }

    if (!updated) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: R36_F03_FEATURE_ID,
        operation: "update",
        units: Math.max(1, parsed.operations?.length ?? 1),
        latencyMs,
        statusCode: 404,
        nowMs: now,
      });
      return null;
    }

    const event = buildCloudEvent<AstClickToEditEventData>({
      type: R36_F03_CLOUDEVENT_TYPE,
      source: R36_F03_CLOUDEVENT_SOURCE,
      subject: `${params.tenantId}:${updated.id}`,
      data: {
        action: "update",
        tenantId: params.tenantId,
        rowId: updated.id,
        status: updated.status,
        version: updated.version,
        auditChecksum: updated.auditChecksum,
        payload: nextPayload,
      },
      nowMs: now,
    });

    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R36_F03_FEATURE_ID,
      operation: "update",
      units: Math.max(1, parsed.operations?.length ?? 1),
      latencyMs,
      statusCode: updated.status === "degraded_fallback" ? 206 : 200,
      nowMs: now,
    });

    return {
      row: updated,
      payload: nextPayload,
      deduplicated: false,
      event,
    };
  }

  softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
    nowMs?: number;
  }): AstClickToEditSoftDeleteResult {
    const startedAt = Date.now();
    const now = params.nowMs ?? startedAt;
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
      nowMs: now,
    });

    const event = deleted
      ? buildCloudEvent<AstClickToEditEventData>({
          type: R36_F03_CLOUDEVENT_TYPE,
          source: R36_F03_CLOUDEVENT_SOURCE,
          subject: `${params.tenantId}:${params.id}`,
          data: {
            action: "softDelete",
            tenantId: params.tenantId,
            rowId: params.id,
            status: "deleted",
            version: 0,
            auditChecksum: sha256Checksum({
              tenantId: params.tenantId,
              rowId: params.id,
              deletedAt: now,
            }),
          },
          nowMs: now,
        })
      : null;

    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R36_F03_FEATURE_ID,
      operation: "softDelete",
      units: 1,
      latencyMs,
      statusCode: deleted ? 200 : 404,
      nowMs: now,
    });

    return {
      deleted,
      event,
    };
  }

  streamSse(params: {
    tenantId: string;
    actorId: string;
    id?: string;
    limit?: number;
    nowMs?: number;
  }): string {
    const startedAt = Date.now();
    const now = params.nowMs ?? startedAt;

    const rows: FeatureStateRow[] = params.id
      ? (() => {
          const found = this.repo.findById(params.tenantId, params.id);
          return found ? [found] : [];
        })()
      : this.repo.listByTenant(params.tenantId, params.limit);

    const events = rows.map((row) => {
      const payload = parseStoredPayload(row);
      const envelope = buildCloudEvent<AstClickToEditEventData>({
        type: R36_F03_CLOUDEVENT_TYPE,
        source: R36_F03_CLOUDEVENT_SOURCE,
        subject: `${params.tenantId}:${row.id}`,
        data: {
          action: "snapshot",
          tenantId: params.tenantId,
          rowId: row.id,
          status: row.status,
          version: row.version,
          auditChecksum: row.auditChecksum,
          payload,
        },
        nowMs: now,
      });

      return {
        id: envelope.id,
        event: R36_F03_CLOUDEVENT_TYPE,
        data: envelope,
      };
    });

    const stream = formatSseStream(events);
    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R36_F03_FEATURE_ID,
      operation: "streamSse",
      units: Math.max(1, rows.length),
      latencyMs,
      statusCode: 200,
      nowMs: now,
    });

    return stream;
  }
}
