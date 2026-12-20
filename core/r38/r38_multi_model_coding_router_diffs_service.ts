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
  DefaultR38PoolAdapter,
  R38_POOL_UNAVAILABLE_CODE,
  type R38DiffHunk,
  type R38PoolAdapter,
} from "./r38_multi_model_coding_router_diffs_adapter";
import {
  R38RouterCreateSchema,
  R38RouterPatchSchema,
  type R38RouterCreateInput,
  type R38RouterPatchInput,
  type R38RouterStatus,
  type R38TargetModel,
} from "./r38_multi_model_coding_router_diffs_schema";

export const R38_FEATURE_ID = "R36-F02" as const;
export const R38_CLOUDEVENT_TYPE =
  "com.atelier.r36.r38_multi_model_coding_router_diffs.v1" as const;
export const R38_CLOUDEVENT_SOURCE =
  "/core/r38/multi-model-coding-router-diffs" as const;

export interface R38StoredPayload {
  prompt: string;
  targetModel: R38TargetModel;
  maxConcurrency: number;
  fileCount: number;
  filePaths: string[];
  cacheKey: string;
  effectiveConcurrency: number;
  backpressureClamped: boolean;
  batchesProcessed: number;
  hunks: R38DiffHunk[];
  totalAddedLines: number;
  totalRemovedLines: number;
  unifiedDiff: string;
  diffChecksum: string;
  degraded: boolean;
  fallbackReason: string | null;
  notes: string | null;
}

export interface R38CreateResult {
  row: FeatureStateRow;
  deduplicated: boolean;
  event: CloudEventEnvelope;
  degraded: boolean;
  latencyMs: number;
}

function measureLatencyMs(startedAtMs: number): number {
  return Math.max(0, Math.round(performance.now() - startedAtMs));
}

function parseStoredPayload(payloadJson: string): R38StoredPayload | null {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed as R38StoredPayload;
    }
    return null;
  } catch {
    return null;
  }
}

export class R38MultiModelCodingRouterDiffsService {
  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    private readonly adapter: R38PoolAdapter = new DefaultR38PoolAdapter(),
    private readonly breaker: TenantCircuitBreaker = new TenantCircuitBreaker(),
  ) {}

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: R38RouterCreateInput;
  }): R38CreateResult {
    const startedAtMs = performance.now();
    const parsed = R38RouterCreateSchema.parse(params.input);

    const existing = this.repo.findByIdempotencyKey(
      params.tenantId,
      params.idempotencyKey,
    );
    if (existing) {
      const existingPayload = parseStoredPayload(existing.payloadJson);
      const degraded =
        existing.status === "degraded_fallback" ||
        existingPayload?.degraded === true;
      const latencyMs = measureLatencyMs(startedAtMs);
      const event = buildCloudEvent({
        type: R38_CLOUDEVENT_TYPE,
        source: R38_CLOUDEVENT_SOURCE,
        subject: existing.id,
        data: {
          tenantId: params.tenantId,
          actorId: params.actorId,
          id: existing.id,
          status: existing.status,
          version: existing.version,
          targetModel: existingPayload?.targetModel ?? parsed.targetModel,
          cacheKey: existingPayload?.cacheKey ?? null,
          diffChecksum: existingPayload?.diffChecksum ?? existing.auditChecksum,
          degraded,
          deduplicated: true,
        },
      });
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: R38_FEATURE_ID,
        operation: "create.deduplicated",
        units: 0,
        latencyMs,
        statusCode: 200,
      });
      return {
        row: existing,
        deduplicated: true,
        event,
        degraded,
        latencyMs,
      };
    }

    let status: R38RouterStatus = "routed";
    let degraded = false;
    let payload: R38StoredPayload;

    const breakerOpen = this.breaker.isOpen(params.tenantId);
    if (breakerOpen) {
      degraded = true;
      status = "degraded_fallback";
      payload = this.buildFallbackPayload(
        parsed.prompt,
        parsed.targetModel,
        parsed.maxConcurrency,
        parsed.files,
        "CIRCUIT_BREAKER_OPEN",
      );
    } else {
      try {
        const dispatchResult = this.adapter.dispatch({
          tenantId: params.tenantId,
          prompt: parsed.prompt,
          targetModel: parsed.targetModel,
          files: parsed.files,
          maxConcurrency: parsed.maxConcurrency,
          simulateDegraded: parsed.simulateDegraded,
        });
        this.breaker.recordSuccess(params.tenantId);
        payload = {
          prompt: parsed.prompt,
          targetModel: dispatchResult.targetModel,
          maxConcurrency: parsed.maxConcurrency,
          fileCount: parsed.files.length,
          filePaths: parsed.files.map((f) => f.path),
          cacheKey: dispatchResult.cacheKey,
          effectiveConcurrency: dispatchResult.effectiveConcurrency,
          backpressureClamped: dispatchResult.backpressureClamped,
          batchesProcessed: dispatchResult.batchesProcessed,
          hunks: dispatchResult.hunks,
          totalAddedLines: dispatchResult.totalAddedLines,
          totalRemovedLines: dispatchResult.totalRemovedLines,
          unifiedDiff: dispatchResult.unifiedDiff,
          diffChecksum: dispatchResult.diffChecksum,
          degraded: false,
          fallbackReason: null,
          notes: null,
        };
      } catch (error: unknown) {
        this.breaker.recordFailure(params.tenantId);
        degraded = true;
        status = "degraded_fallback";
        const fallbackReason =
          error instanceof Error ? error.message : R38_POOL_UNAVAILABLE_CODE;
        payload = this.buildFallbackPayload(
          parsed.prompt,
          parsed.targetModel,
          parsed.maxConcurrency,
          parsed.files,
          fallbackReason,
        );
      }
    }

    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload,
    });

    const latencyMs = measureLatencyMs(startedAtMs);
    const event = buildCloudEvent({
      type: R38_CLOUDEVENT_TYPE,
      source: R38_CLOUDEVENT_SOURCE,
      subject: row.id,
      data: {
        tenantId: params.tenantId,
        actorId: params.actorId,
        id: row.id,
        status: row.status,
        version: row.version,
        targetModel: payload.targetModel,
        cacheKey: payload.cacheKey,
        diffChecksum: payload.diffChecksum,
        fileCount: payload.fileCount,
        degraded,
        deduplicated,
      },
    });

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R38_FEATURE_ID,
      operation: degraded ? "create.degraded_fallback" : "create",
      units: parsed.files.length,
      latencyMs,
      statusCode: degraded ? 202 : 201,
    });

    return {
      row,
      deduplicated,
      event,
      degraded,
      latencyMs,
    };
  }

  list(tenantId: string): FeatureStateRow[] {
    const startedAtMs = performance.now();
    const rows = this.repo.listByTenant(tenantId);
    const latencyMs = measureLatencyMs(startedAtMs);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: R38_FEATURE_ID,
      operation: "list",
      units: rows.length,
      latencyMs,
      statusCode: 200,
    });
    return rows;
  }

  getById(tenantId: string, id: string): FeatureStateRow | null {
    const startedAtMs = performance.now();
    const row = this.repo.findById(tenantId, id);
    const latencyMs = measureLatencyMs(startedAtMs);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: R38_FEATURE_ID,
      operation: "getById",
      units: row ? 1 : 0,
      latencyMs,
      statusCode: row ? 200 : 404,
    });
    return row;
  }

  findOwnerTenantById(id: string): string | null {
    return this.repo.findOwnerTenantById(id);
  }

  update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: R38RouterPatchInput;
  }): FeatureStateRow | null {
    const startedAtMs = performance.now();
    const parsed = R38RouterPatchSchema.parse(params.input);

    const current = this.repo.findById(params.tenantId, params.id);
    if (!current) {
      const latencyMs = measureLatencyMs(startedAtMs);
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: R38_FEATURE_ID,
        operation: "update",
        units: 0,
        latencyMs,
        statusCode: 404,
      });
      return null;
    }

    const existingPayload = parseStoredPayload(current.payloadJson);
    const nextPayload: R38StoredPayload | undefined = existingPayload
      ? {
          ...existingPayload,
          targetModel: parsed.targetModel ?? existingPayload.targetModel,
          notes:
            parsed.notes !== undefined ? parsed.notes : existingPayload.notes,
          degraded:
            parsed.status !== undefined
              ? parsed.status === "degraded_fallback"
              : existingPayload.degraded,
        }
      : undefined;

    try {
      const updated = this.repo.updateWithOptimisticLock({
        tenantId: params.tenantId,
        id: params.id,
        expectedVersion: parsed.expectedVersion,
        status: parsed.status,
        payload: nextPayload,
      });
      const latencyMs = measureLatencyMs(startedAtMs);
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: R38_FEATURE_ID,
        operation: "update",
        units: updated ? 1 : 0,
        latencyMs,
        statusCode: updated ? 200 : 404,
      });
      return updated;
    } catch (error: unknown) {
      const latencyMs = measureLatencyMs(startedAtMs);
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: R38_FEATURE_ID,
        operation: "update.conflict",
        units: 0,
        latencyMs,
        statusCode: 409,
      });
      throw error;
    }
  }

  softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
  }): boolean {
    const startedAtMs = performance.now();
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    const latencyMs = measureLatencyMs(startedAtMs);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R38_FEATURE_ID,
      operation: "softDelete",
      units: deleted ? 1 : 0,
      latencyMs,
      statusCode: deleted ? 200 : 404,
    });
    return deleted;
  }

  streamSse(tenantId: string, id: string): string | null {
    const startedAtMs = performance.now();
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      const latencyMs = measureLatencyMs(startedAtMs);
      this.usageLedger.record({
        tenantId,
        actorId: "system",
        featureId: R38_FEATURE_ID,
        operation: "streamSse",
        units: 0,
        latencyMs,
        statusCode: 404,
      });
      return null;
    }

    const payload = parseStoredPayload(row.payloadJson);
    const events: Array<{ event: string; id: string; data: unknown }> = [
      {
        id: `${row.id}:0`,
        event: "r38.route.started",
        data: {
          id: row.id,
          tenantId: row.tenantId,
          status: row.status,
          version: row.version,
          targetModel: payload?.targetModel ?? null,
          cacheKey: payload?.cacheKey ?? null,
          degraded: payload?.degraded ?? row.status === "degraded_fallback",
        },
      },
    ];

    const hunks = payload?.hunks ?? [];
    if (hunks.length > 0) {
      hunks.forEach((hunk, index) => {
        events.push({
          id: `${row.id}:${index + 1}`,
          event: "r38.diff.hunk",
          data: {
            path: hunk.path,
            header: hunk.header,
            addedLines: hunk.addedLines,
            removedLines: hunk.removedLines,
            hunkChecksum: hunk.hunkChecksum,
          },
        });
      });
    } else if (payload?.degraded || row.status === "degraded_fallback") {
      events.push({
        id: `${row.id}:1`,
        event: "r38.route.degraded_fallback",
        data: {
          id: row.id,
          fallbackReason: payload?.fallbackReason ?? R38_POOL_UNAVAILABLE_CODE,
          fileCount: payload?.fileCount ?? 0,
        },
      });
    }

    events.push({
      id: `${row.id}:${events.length}`,
      event: "r38.route.completed",
      data: {
        id: row.id,
        status: row.status,
        version: row.version,
        totalAddedLines: payload?.totalAddedLines ?? 0,
        totalRemovedLines: payload?.totalRemovedLines ?? 0,
        diffChecksum: payload?.diffChecksum ?? row.auditChecksum,
        auditChecksum: row.auditChecksum,
      },
    });

    const sseBody = formatSseStream(events);
    const latencyMs = measureLatencyMs(startedAtMs);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: R38_FEATURE_ID,
      operation: "streamSse",
      units: events.length,
      latencyMs,
      statusCode: 200,
    });
    return sseBody;
  }

  private buildFallbackPayload(
    prompt: string,
    targetModel: R38TargetModel,
    maxConcurrency: number,
    files: ReadonlyArray<{
      path: string;
      originalContent: string;
      patchedContent: string;
    }>,
    fallbackReason: string,
  ): R38StoredPayload {
    const cacheKey = sha256Checksum({
      targetModel,
      prompt,
      files,
    });
    const diffChecksum = sha256Checksum({
      degraded: true,
      cacheKey,
      fallbackReason,
    });
    return {
      prompt,
      targetModel,
      maxConcurrency,
      fileCount: files.length,
      filePaths: files.map((f) => f.path),
      cacheKey,
      effectiveConcurrency: 1,
      backpressureClamped: files.length > 1,
      batchesProcessed: 0,
      hunks: [],
      totalAddedLines: 0,
      totalRemovedLines: 0,
      unifiedDiff: "",
      diffChecksum,
      degraded: true,
      fallbackReason,
      notes: null,
    };
  }
}
