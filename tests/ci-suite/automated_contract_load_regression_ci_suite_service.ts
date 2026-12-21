import type {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  FeatureStateRow,
  UsageLedgerEntry,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  sha256Checksum,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  detectSchemaDrift,
  evaluateIdorProbes,
  evaluateLoadAndSla,
  type IdorEvaluationResult,
  type LoadAndSlaResult,
  type SchemaDriftResult,
} from "./automated_contract_load_regression_ci_suite_adapter";
import {
  CiSuiteCreateSchema,
  type CiSuiteCreateInput,
  CiSuitePatchSchema,
  type CiSuitePatchInput,
  type CiSuiteStatus,
  R36_F15_CLOUDEVENT_TYPE,
  R36_F15_FEATURE_ID,
  SchemaDriftCheckSchema,
  type SchemaDriftCheckInput,
} from "./automated_contract_load_regression_ci_suite_schema";

const CLOUDEVENT_SOURCE = "/tests/ci-suite/r36-f15";

export class ReplayConflict extends Error {
  constructor(readonly status: 410 | 422) {
    super(
      status === 410
        ? "Report was deleted"
        : "Idempotency key already used for different evidence",
    );
  }
}

export interface CiSuiteEvaluationPayload {
  requestHash: string;
  suiteName: string;
  schemaDrift: SchemaDriftResult;
  idorEvaluation: IdorEvaluationResult;
  loadAndSla: LoadAndSlaResult;
  degradedReason: string | null;
}

export interface CiSuiteCreateResult {
  row: FeatureStateRow;
  payload: CiSuiteEvaluationPayload;
  deduplicated: boolean;
  cloudEvent: CloudEventEnvelope<CiSuiteEvaluationPayload>;
  ledgerEntry: UsageLedgerEntry;
}

export interface SchemaDriftCheckServiceResult {
  drift: SchemaDriftResult;
  cloudEvent: CloudEventEnvelope<SchemaDriftResult>;
  ledgerEntry: UsageLedgerEntry;
}

export class AutomatedContractLoadRegressionCiSuiteService {
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    breaker?: TenantCircuitBreaker,
  ) {
    this.breaker = breaker ?? new TenantCircuitBreaker();
  }

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: CiSuiteCreateInput;
    nowMs?: number;
  }): CiSuiteCreateResult {
    const startMs = Date.now();
    const parsed = CiSuiteCreateSchema.parse(params.input);

    const requestHash = sha256Checksum(parsed);
    const existing = this.repo.findByIdempotencyKey(
      params.tenantId,
      params.idempotencyKey,
    );
    if (existing) {
      const existingPayload = JSON.parse(
        existing.payloadJson,
      ) as CiSuiteEvaluationPayload;
      if (existing.deletedAt !== null) throw new ReplayConflict(410);
      if (existingPayload.requestHash !== requestHash)
        throw new ReplayConflict(422);
      const cloudEvent = buildCloudEvent({
        type: R36_F15_CLOUDEVENT_TYPE,
        source: CLOUDEVENT_SOURCE,
        subject: existing.id,
        data: existingPayload,
        nowMs: params.nowMs,
      });
      const ledgerEntry = this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: R36_F15_FEATURE_ID,
        operation: "ci_suite.create.deduplicated",
        units: 0,
        latencyMs: Math.max(0, Date.now() - startMs),
        statusCode: 200,
        nowMs: params.nowMs,
      });
      return {
        row: existing,
        payload: existingPayload,
        deduplicated: true,
        cloudEvent,
        ledgerEntry,
      };
    }

    const schemaDrift = detectSchemaDrift(
      parsed.baselineContract,
      parsed.candidateContract,
    );
    const idorEvaluation = evaluateIdorProbes(parsed.idorProbes);
    const loadAndSla = evaluateLoadAndSla({
      loadSamples: parsed.loadSamples,
      pipelineDurationMs: parsed.pipelineDurationMs,
      maxPipelineDurationMs: parsed.maxPipelineDurationMs,
    });

    const breakerOpen = this.breaker.isOpen(params.tenantId);
    const missing =
      parsed.pipelineDurationMs === undefined ||
      !loadAndSla.sampleCount ||
      !idorEvaluation.crossTenantProbes ||
      !idorEvaluation.sameTenantProbes;
    const isDegraded = missing || breakerOpen;
    let status: CiSuiteStatus;
    let degradedReason: string | null = null;
    if (isDegraded) {
      status = "degraded_fallback";
      degradedReason = breakerOpen
        ? "circuit_breaker_open"
        : "incomplete_evidence";
    } else if (
      schemaDrift.compatible &&
      idorEvaluation.passed &&
      loadAndSla.errorCount === 0 &&
      loadAndSla.withinPipelineSla
    ) {
      status = "passed";
      this.breaker.recordSuccess(params.tenantId);
    } else {
      status = "failed";
    }

    const payload: CiSuiteEvaluationPayload = {
      requestHash,
      suiteName: parsed.suiteName,
      schemaDrift,
      idorEvaluation,
      loadAndSla,
      degradedReason,
    };

    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload,
      nowMs: params.nowMs,
    });

    const cloudEvent = buildCloudEvent({
      type: R36_F15_CLOUDEVENT_TYPE,
      source: CLOUDEVENT_SOURCE,
      subject: row.id,
      data: payload,
      nowMs: params.nowMs,
    });

    const ledgerEntry = this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R36_F15_FEATURE_ID,
      operation: "ci_suite.create",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startMs),
      statusCode: isDegraded ? 202 : 201,
      nowMs: params.nowMs,
    });

    return {
      row,
      payload,
      deduplicated,
      cloudEvent,
      ledgerEntry,
    };
  }

  checkSchemaDrift(params: {
    tenantId: string;
    actorId: string;
    input: SchemaDriftCheckInput;
    nowMs?: number;
  }): SchemaDriftCheckServiceResult {
    const startMs = Date.now();
    const parsed = SchemaDriftCheckSchema.parse(params.input);
    const drift = detectSchemaDrift(
      parsed.baselineContract,
      parsed.candidateContract,
    );

    const cloudEvent = buildCloudEvent({
      type: R36_F15_CLOUDEVENT_TYPE,
      source: CLOUDEVENT_SOURCE,
      subject: `schema-drift:${params.tenantId}`,
      data: drift,
      nowMs: params.nowMs,
    });

    const ledgerEntry = this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R36_F15_FEATURE_ID,
      operation: "ci_suite.schema_drift_check",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startMs),
      statusCode: 200,
      nowMs: params.nowMs,
    });

    return {
      drift,
      cloudEvent,
      ledgerEntry,
    };
  }

  list(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.repo.listByTenant(tenantId, limit);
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
    input: CiSuitePatchInput;
    nowMs?: number;
  }): FeatureStateRow | null {
    const startMs = Date.now();
    const parsed = CiSuitePatchSchema.parse(params.input);
    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status,
      nowMs: params.nowMs,
    });

    if (updated) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: R36_F15_FEATURE_ID,
        operation: "ci_suite.update",
        units: 1,
        latencyMs: Math.max(0, Date.now() - startMs),
        statusCode: 200,
        nowMs: params.nowMs,
      });
    }

    return updated;
  }

  softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
    nowMs?: number;
  }): boolean {
    const startMs = Date.now();
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
      nowMs: params.nowMs,
    });

    if (deleted) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: R36_F15_FEATURE_ID,
        operation: "ci_suite.delete",
        units: 1,
        latencyMs: Math.max(0, Date.now() - startMs),
        statusCode: 200,
        nowMs: params.nowMs,
      });
    }

    return deleted;
  }

  streamSse(tenantId: string, limit = 50): string {
    const rows = this.repo.listByTenant(tenantId, limit);
    return formatSseStream(
      rows.map((row) => ({
        id: row.id,
        event: R36_F15_CLOUDEVENT_TYPE,
        data: {
          id: row.id,
          tenantId: row.tenantId,
          status: row.status,
          version: row.version,
          updatedAt: row.updatedAt,
          payload: JSON.parse(row.payloadJson) as CiSuiteEvaluationPayload,
        },
      })),
    );
  }
}
