import {
  type DrizzleFeatureStateRepository,
  type DrizzleRebacStoreRepository,
  type DrizzleUsageLedgerRepository,
  type FeatureStateRow,
  type PersistedOutboxRow,
  type PersistedRebacTupleRow,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  sha256Checksum,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  DefaultR22RebacAdapter,
  evaluateLookupResources,
  type R22RebacAdapter,
  type RebacOutboxReplayEntry,
} from "./r22_authzed_rebac_tenant_isolation_adapter";
import {
  type R22RebacCreateInput,
  R22RebacCreateSchema,
  R22RebacLookupResourcesSchema,
  type R22RebacPatchInput,
  R22RebacPatchSchema,
  type RebacObjectType,
  RebacObjectTypeSchema,
  type RebacRelation,
  RebacRelationSchema,
  type RebacStatus,
  type RebacTuple,
} from "./r22_authzed_rebac_tenant_isolation_schema";

export const F09_EVENT_TYPE =
  "com.atelier.r36.r22_authzed_rebac_tenant_isolation.v1";

const F09_FEATURE_ID = "R36-F09";
const F09_EVENT_SOURCE = "/r36/auth/rebac/r22-authzed-tenant-isolation";

export interface R22RebacPersistedPayload {
  actorId: string;
  checkSubject: string;
  checkRelation: RebacRelation;
  checkObjectType: RebacObjectType;
  checkObjectId: string;
  tuples: RebacTuple[];
  allowed: boolean;
  status: RebacStatus;
  matchedRelations: RebacRelation[];
  effectiveTupleCount: number;
  ignoredCrossTenantTuples: RebacTuple[];
  crossTenantViolations: RebacTuple[];
  crossTenantViolationDetected: boolean;
  hopCount: number;
  cycleDetected: boolean;
  resolutionPath: string[];
  zedToken: string;
  outboxReplayEntry: RebacOutboxReplayEntry;
  degraded: boolean;
  degradedReason: string | null;
}

function persistedRowToTuple(row: PersistedRebacTupleRow): RebacTuple | null {
  const relation = RebacRelationSchema.safeParse(row.relation);
  const objectType = RebacObjectTypeSchema.safeParse(row.objectType);
  if (!relation.success || !objectType.success) {
    return null;
  }
  return {
    subject: row.subject,
    relation: relation.data,
    objectType: objectType.data,
    objectId: row.objectId,
    objectTenantId: row.tenantId,
  };
}

function tupleDedupKey(tuple: RebacTuple): string {
  return `${tuple.objectTenantId}|${tuple.subject}|${tuple.relation}|${tuple.objectType}|${tuple.objectId}`;
}

function mergeTuples(
  storedTuples: readonly RebacTuple[],
  requestTuples: readonly RebacTuple[],
): RebacTuple[] {
  const seen = new Set<string>();
  const merged: RebacTuple[] = [];

  for (const tuple of requestTuples) {
    const key = tupleDedupKey(tuple);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(tuple);
    }
  }
  for (const tuple of storedTuples) {
    const key = tupleDedupKey(tuple);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(tuple);
    }
  }

  return merged;
}

function buildDegradedFallbackPayload(params: {
  tenantId: string;
  actorId: string;
  input: R22RebacCreateInput;
  reason: string;
}): R22RebacPersistedPayload {
  const sameTenantTuples: RebacTuple[] = [];
  const crossTenantViolations: RebacTuple[] = [];

  for (const tuple of params.input.tuples) {
    if (tuple.objectTenantId !== params.tenantId) {
      crossTenantViolations.push(tuple);
    } else {
      sameTenantTuples.push(tuple);
    }
  }

  const zedToken = sha256Checksum({
    callerTenantId: params.tenantId,
    checkSubject: params.input.checkSubject,
    checkRelation: params.input.checkRelation,
    checkObjectType: params.input.checkObjectType,
    checkObjectId: params.input.checkObjectId,
    degraded: true,
    reason: params.reason,
  });

  const outboxReplayEntry: RebacOutboxReplayEntry = {
    eventId: sha256Checksum({
      tenantId: params.tenantId,
      zedToken,
      operation: "check_permission",
      allowed: false,
      degraded: true,
      crossTenantViolationCount: crossTenantViolations.length,
    }),
    tenantId: params.tenantId,
    zedToken,
    operation: "check_permission",
    allowed: false,
    crossTenantViolationCount: crossTenantViolations.length,
    recordedAt: new Date().toISOString(),
  };

  return {
    actorId: params.actorId,
    checkSubject: params.input.checkSubject,
    checkRelation: params.input.checkRelation,
    checkObjectType: params.input.checkObjectType,
    checkObjectId: params.input.checkObjectId,
    tuples: params.input.tuples,
    allowed: false,
    status: "degraded_fallback",
    matchedRelations: [],
    effectiveTupleCount: sameTenantTuples.length,
    ignoredCrossTenantTuples: crossTenantViolations,
    crossTenantViolations,
    crossTenantViolationDetected: crossTenantViolations.length > 0,
    hopCount: 0,
    cycleDetected: false,
    resolutionPath: [],
    zedToken,
    outboxReplayEntry,
    degraded: true,
    degradedReason: params.reason,
  };
}

export class R22AuthzedRebacTenantIsolationService {
  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    private readonly adapter: R22RebacAdapter = new DefaultR22RebacAdapter(),
    private readonly breaker: TenantCircuitBreaker = new TenantCircuitBreaker(),
    private readonly rebacStore?: DrizzleRebacStoreRepository,
  ) {}

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: R22RebacCreateInput;
  }): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
    degraded: boolean;
    latencyMs: number;
  } {
    const startedAt = Date.now();
    const parsedInput = R22RebacCreateSchema.parse(params.input);

    const existing = this.repo.findByIdempotencyKey(
      params.tenantId,
      params.idempotencyKey,
    );
    if (existing) {
      const existingPayload = JSON.parse(
        existing.payloadJson,
      ) as Partial<R22RebacPersistedPayload>;
      const degraded =
        existing.status === "degraded_fallback" ||
        existingPayload.degraded === true;
      const event = buildCloudEvent({
        type: F09_EVENT_TYPE,
        source: F09_EVENT_SOURCE,
        subject: existing.id,
        data: {
          id: existing.id,
          tenantId: params.tenantId,
          actorId: params.actorId,
          status: existing.status,
          allowed: existingPayload.allowed ?? false,
          degraded,
          deduplicated: true,
          version: existing.version,
          zedToken: existingPayload.zedToken ?? null,
          auditChecksum: existing.auditChecksum,
        },
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F09_FEATURE_ID,
        operation: "create_deduplicated",
        units: parsedInput.tuples.length,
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

    const storedTuples = this.loadPersistedTenantTuples(params.tenantId);
    const mergedTuples = mergeTuples(storedTuples, parsedInput.tuples);
    const evaluationInput: R22RebacCreateInput = {
      ...parsedInput,
      tuples: mergedTuples,
    };

    const evaluation = this.evaluateWithCircuitBreaker({
      tenantId: params.tenantId,
      actorId: params.actorId,
      input: evaluationInput,
    });

    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status: evaluation.payload.status,
      payload: { ...evaluation.payload, grantedTuples: parsedInput.tuples },
    });

    if (this.rebacStore && !deduplicated) {
      if (!evaluation.degraded) {
        for (const tuple of parsedInput.tuples) {
          if (tuple.objectTenantId === params.tenantId) {
            this.rebacStore.upsertTuple({
              tenantId: params.tenantId,
              subject: tuple.subject,
              relation: tuple.relation,
              objectType: tuple.objectType,
              objectId: tuple.objectId,
            });
          }
        }
      }
      this.rebacStore.enqueueOutbox({
        tenantId: params.tenantId,
        eventType: F09_EVENT_TYPE,
        payload: {
          id: row.id,
          tenantId: params.tenantId,
          actorId: params.actorId,
          status: row.status,
          allowed: evaluation.payload.allowed,
          degraded: evaluation.degraded,
          zedToken: evaluation.payload.zedToken,
          hopCount: evaluation.payload.hopCount,
          cycleDetected: evaluation.payload.cycleDetected,
          crossTenantViolationCount:
            evaluation.payload.crossTenantViolations.length,
          outboxReplayEntry: evaluation.payload.outboxReplayEntry,
          auditChecksum: row.auditChecksum,
        },
      });
    }

    const event = buildCloudEvent({
      type: F09_EVENT_TYPE,
      source: F09_EVENT_SOURCE,
      subject: row.id,
      data: {
        id: row.id,
        tenantId: params.tenantId,
        actorId: params.actorId,
        status: row.status,
        allowed: evaluation.payload.allowed,
        degraded: evaluation.degraded,
        deduplicated,
        version: row.version,
        zedToken: evaluation.payload.zedToken,
        hopCount: evaluation.payload.hopCount,
        cycleDetected: evaluation.payload.cycleDetected,
        crossTenantViolationDetected:
          evaluation.payload.crossTenantViolationDetected,
        auditChecksum: row.auditChecksum,
      },
    });

    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F09_FEATURE_ID,
      operation: evaluation.degraded ? "create_degraded_fallback" : "create",
      units: parsedInput.tuples.length,
      latencyMs,
      statusCode: evaluation.degraded ? 503 : deduplicated ? 200 : 201,
    });

    return {
      row,
      deduplicated,
      event,
      degraded: evaluation.degraded,
      latencyMs,
    };
  }

  lookupResources(params: {
    tenantId: string;
    subject: string;
    relation: RebacRelation;
    objectType: RebacObjectType;
  }): string[] {
    const startedAt = Date.now();
    const parsed = R22RebacLookupResourcesSchema.parse(params);

    if (this.breaker.isOpen(parsed.tenantId)) {
      this.usageLedger.record({
        tenantId: parsed.tenantId,
        actorId: parsed.subject,
        featureId: F09_FEATURE_ID,
        operation: "lookup_resources_degraded",
        units: 1,
        latencyMs: Math.max(0, Date.now() - startedAt),
        statusCode: 503,
      });
      return [];
    }

    const tenantTuples = this.rebacStore
      ? this.loadPersistedTenantTuples(parsed.tenantId)
      : this.loadTuplesFromFeatureState(parsed.tenantId);

    const lookupParams = {
      callerTenantId: parsed.tenantId,
      subject: parsed.subject,
      relation: parsed.relation,
      objectType: parsed.objectType,
      tuples: tenantTuples,
    };

    const result = this.adapter.lookupResources
      ? this.adapter.lookupResources(lookupParams)
      : evaluateLookupResources(lookupParams);

    this.usageLedger.record({
      tenantId: parsed.tenantId,
      actorId: parsed.subject,
      featureId: F09_FEATURE_ID,
      operation: "lookup_resources",
      units: Math.max(1, result.objectIds.length),
      latencyMs: Math.max(0, Date.now() - startedAt),
      statusCode: 200,
    });

    return result.objectIds;
  }

  replayOutbox(params: { tenantId: string; actorId: string; limit?: number }): {
    replayedCount: number;
    entries: PersistedOutboxRow[];
  } {
    const startedAt = Date.now();
    const entries = this.rebacStore
      ? this.rebacStore.replayPendingOutbox(params.tenantId, params.limit)
      : [];

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F09_FEATURE_ID,
      operation: "replay_outbox",
      units: Math.max(1, entries.length),
      latencyMs: Math.max(0, Date.now() - startedAt),
      statusCode: 200,
    });

    return {
      replayedCount: entries.length,
      entries,
    };
  }

  listPersistedTuples(tenantId: string): PersistedRebacTupleRow[] {
    const startedAt = Date.now();
    const tuples = this.rebacStore
      ? this.rebacStore.listTuplesByTenant(tenantId)
      : [];

    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: F09_FEATURE_ID,
      operation: "list_persisted_tuples",
      units: Math.max(1, tuples.length),
      latencyMs: Math.max(0, Date.now() - startedAt),
      statusCode: 200,
    });

    return tuples;
  }

  list(tenantId: string): FeatureStateRow[] {
    const startedAt = Date.now();
    const rows = this.repo.listByTenant(tenantId);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: F09_FEATURE_ID,
      operation: "list",
      units: Math.max(1, rows.length),
      latencyMs: Math.max(0, Date.now() - startedAt),
      statusCode: 200,
    });
    return rows;
  }

  getById(tenantId: string, id: string): FeatureStateRow | null {
    const startedAt = Date.now();
    const row = this.repo.findById(tenantId, id);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: F09_FEATURE_ID,
      operation: "get_by_id",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startedAt),
      statusCode: row ? 200 : 404,
    });
    return row;
  }

  findOwnerTenantById(id: string): string | null {
    const startedAt = Date.now();
    const ownerTenantId = this.repo.findOwnerTenantById(id);
    if (ownerTenantId) {
      this.usageLedger.record({
        tenantId: ownerTenantId,
        actorId: "system",
        featureId: F09_FEATURE_ID,
        operation: "find_owner_tenant",
        units: 1,
        latencyMs: Math.max(0, Date.now() - startedAt),
        statusCode: 200,
      });
    }
    return ownerTenantId;
  }

  update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: R22RebacPatchInput;
  }): FeatureStateRow | null {
    const startedAt = Date.now();
    const parsedPatch = R22RebacPatchSchema.parse(params.input);
    const existing = this.repo.findById(params.tenantId, params.id);

    if (!existing) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F09_FEATURE_ID,
        operation: "update",
        units: 1,
        latencyMs: Math.max(0, Date.now() - startedAt),
        statusCode: 404,
      });
      return null;
    }

    const currentPayload = JSON.parse(
      existing.payloadJson,
    ) as R22RebacPersistedPayload;

    let nextPayload: R22RebacPersistedPayload = {
      ...currentPayload,
      actorId: params.actorId,
    };

    if (parsedPatch.tuples) {
      const storedTuples = this.loadPersistedTenantTuples(params.tenantId);
      const mergedTuples = mergeTuples(storedTuples, parsedPatch.tuples);
      const reEvaluated = this.evaluateWithCircuitBreaker({
        tenantId: params.tenantId,
        actorId: params.actorId,
        input: {
          checkSubject: currentPayload.checkSubject,
          checkRelation: currentPayload.checkRelation,
          checkObjectType: currentPayload.checkObjectType,
          checkObjectId: currentPayload.checkObjectId,
          tuples: mergedTuples,
        },
      });
      nextPayload = reEvaluated.payload;

      if (this.rebacStore && !reEvaluated.degraded) {
        for (const tuple of parsedPatch.tuples) {
          if (tuple.objectTenantId === params.tenantId) {
            this.rebacStore.upsertTuple({
              tenantId: params.tenantId,
              subject: tuple.subject,
              relation: tuple.relation,
              objectType: tuple.objectType,
              objectId: tuple.objectId,
            });
          }
        }
      }
    }

    if (parsedPatch.status !== undefined) {
      const nextStatus: RebacStatus = parsedPatch.status;
      nextPayload = {
        ...nextPayload,
        status: nextStatus,
        allowed: nextStatus === "allowed" ? nextPayload.allowed : false,
        degraded: nextStatus === "degraded_fallback",
      };
    }

    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: parsedPatch.expectedVersion,
      status: nextPayload.status,
      payload: nextPayload,
    });

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F09_FEATURE_ID,
      operation: "update",
      units: parsedPatch.tuples ? parsedPatch.tuples.length : 1,
      latencyMs: Math.max(0, Date.now() - startedAt),
      statusCode: updated ? 200 : 404,
    });

    return updated;
  }

  softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
  }): boolean {
    const startedAt = Date.now();
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F09_FEATURE_ID,
      operation: "soft_delete",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startedAt),
      statusCode: deleted ? 200 : 404,
    });
    return deleted;
  }

  streamSse(tenantId: string, id: string): string | null {
    const startedAt = Date.now();
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      this.usageLedger.record({
        tenantId,
        actorId: "system",
        featureId: F09_FEATURE_ID,
        operation: "stream_sse",
        units: 1,
        latencyMs: Math.max(0, Date.now() - startedAt),
        statusCode: 404,
      });
      return null;
    }

    const payload = JSON.parse(row.payloadJson) as R22RebacPersistedPayload;
    const stream = formatSseStream([
      {
        id: `${row.id}:v${row.version}`,
        event: F09_EVENT_TYPE,
        data: {
          id: row.id,
          tenantId: row.tenantId,
          status: row.status,
          version: row.version,
          allowed: payload.allowed,
          degraded: payload.degraded,
          zedToken: payload.zedToken,
          hopCount: payload.hopCount,
          cycleDetected: payload.cycleDetected,
          crossTenantViolationDetected: payload.crossTenantViolationDetected,
          auditChecksum: row.auditChecksum,
          outboxReplayEntry: payload.outboxReplayEntry,
        },
      },
    ]);

    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: F09_FEATURE_ID,
      operation: "stream_sse",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startedAt),
      statusCode: 200,
    });

    return stream;
  }

  private loadPersistedTenantTuples(tenantId: string): RebacTuple[] {
    if (!this.rebacStore) return [];
    const persistedRows = this.rebacStore.listTuplesByTenant(tenantId);
    const tuples: RebacTuple[] = [];
    for (const row of persistedRows) {
      const converted = persistedRowToTuple(row);
      if (converted) {
        tuples.push(converted);
      }
    }
    return tuples;
  }

  private loadTuplesFromFeatureState(tenantId: string): RebacTuple[] {
    const rows = this.repo.listByTenant(tenantId, 200);
    const seen = new Set<string>();
    const tuples: RebacTuple[] = [];
    for (const row of rows) {
      const payload = JSON.parse(
        row.payloadJson,
      ) as Partial<R22RebacPersistedPayload>;
      if (!Array.isArray(payload.tuples)) continue;
      for (const tuple of payload.tuples) {
        if (tuple.objectTenantId !== tenantId) continue;
        const key = tupleDedupKey(tuple);
        if (!seen.has(key)) {
          seen.add(key);
          tuples.push(tuple);
        }
      }
    }
    return tuples;
  }

  private evaluateWithCircuitBreaker(params: {
    tenantId: string;
    actorId: string;
    input: R22RebacCreateInput;
  }): { payload: R22RebacPersistedPayload; degraded: boolean } {
    if (this.breaker.isOpen(params.tenantId)) {
      return {
        degraded: true,
        payload: buildDegradedFallbackPayload({
          tenantId: params.tenantId,
          actorId: params.actorId,
          input: params.input,
          reason: "CIRCUIT_BREAKER_OPEN",
        }),
      };
    }

    try {
      const result = this.adapter.evaluate({
        callerTenantId: params.tenantId,
        input: params.input,
      });
      this.breaker.recordSuccess(params.tenantId);

      return {
        degraded: false,
        payload: {
          actorId: params.actorId,
          checkSubject: params.input.checkSubject,
          checkRelation: params.input.checkRelation,
          checkObjectType: params.input.checkObjectType,
          checkObjectId: params.input.checkObjectId,
          tuples: params.input.tuples,
          allowed: result.allowed,
          status: result.status,
          matchedRelations: result.matchedRelations,
          effectiveTupleCount: result.effectiveTupleCount,
          ignoredCrossTenantTuples: result.ignoredCrossTenantTuples,
          crossTenantViolations: result.crossTenantViolations,
          crossTenantViolationDetected: result.crossTenantViolationDetected,
          hopCount: result.hopCount,
          cycleDetected: result.cycleDetected,
          resolutionPath: result.resolutionPath,
          zedToken: result.zedToken,
          outboxReplayEntry: result.outboxReplayEntry,
          degraded: false,
          degradedReason: null,
        },
      };
    } catch (error) {
      this.breaker.recordFailure(params.tenantId);
      const reason =
        error instanceof Error ? error.message : "OWN19_REBAC_UNAVAILABLE";
      return {
        degraded: true,
        payload: buildDegradedFallbackPayload({
          tenantId: params.tenantId,
          actorId: params.actorId,
          input: params.input,
          reason,
        }),
      };
    }
  }
}
