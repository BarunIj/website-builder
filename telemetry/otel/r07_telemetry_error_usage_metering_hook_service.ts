import type {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  FeatureStateRow,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  evaluateAdaptiveSampling,
  evaluateTelemetrySloWindow,
  F11_CONTRACT,
} from "./r07_telemetry_error_usage_metering_hook_adapter";
import type {
  OtelSampleCheckInput,
  OtelTelemetryCreateInput,
  OtelTelemetryPatchInput,
} from "./r07_telemetry_error_usage_metering_hook_schema";

export const F11_FEATURE_ID = "R36-F11" as const;
export const F11_EVENT_TYPE =
  "com.atelier.r36.r07_telemetry_error_usage_metering_hook.v1" as const;

export class R07TelemetryErrorUsageMeteringService {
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
    input: OtelTelemetryCreateInput;
  }): {
    row: FeatureStateRow;
    deduplicated: boolean;
    degraded: boolean;
    event: CloudEventEnvelope;
    latencyMs: number;
  } {
    const started = Date.now();
    const degraded =
      Boolean(params.input.simulateDegraded) ||
      this.breaker.isOpen(params.tenantId);

    // The local reducer works without an exporter. Preserve measured failures
    // when the provider is unavailable and keep sensitive attributes out of storage.
    const evaluation = evaluateTelemetrySloWindow(params.input);

    const status = degraded
      ? "degraded_fallback"
      : evaluation.sloBreached
        ? "slo_breach"
        : "healthy";

    const created = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload: {
        contract: F11_CONTRACT,
        serviceName: params.input.serviceName,
        windowLabel: params.input.windowLabel,
        sloTargetAvailability: params.input.sloTargetAvailability,
        p95ThresholdMs: params.input.p95ThresholdMs,
        evaluation,
        createdBy: params.actorId,
      },
    });

    const latencyMs = Math.max(0, Date.now() - started);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F11_FEATURE_ID,
      operation: created.deduplicated ? "create_deduplicated" : "create",
      units: params.input.spans.length,
      latencyMs,
      statusCode: created.deduplicated ? 200 : 201,
    });

    const event = buildCloudEvent({
      type: F11_EVENT_TYPE,
      source: `/website-builder/${F11_FEATURE_ID}`,
      subject: created.row.id,
      data: {
        tenantId: params.tenantId,
        id: created.row.id,
        status: created.row.status,
        sloBreached: evaluation.sloBreached,
        retainedSpans: evaluation.retainedSpans,
      },
    });

    return {
      row: created.row,
      deduplicated: created.deduplicated,
      degraded,
      event,
      latencyMs,
    };
  }

  sampleBatch(params: {
    tenantId: string;
    actorId: string;
    input: OtelSampleCheckInput;
  }) {
    const started = performance.now();
    const result = evaluateAdaptiveSampling({
      spans: params.input.spans,
      p95ThresholdMs: params.input.p95ThresholdMs,
      costAnomalyThresholdUsd: params.input.costAnomalyThresholdUsd,
      headSampleRate: params.input.headSampleRate,
    });
    const latencyMs = Number(
      Math.max(0, performance.now() - started).toFixed(3),
    );
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F11_FEATURE_ID,
      operation: "sample_batch",
      units: params.input.spans.length,
      latencyMs: Math.round(latencyMs),
      statusCode: 200,
    });
    return {
      contract: F11_CONTRACT,
      latencyMs,
      ...result,
    };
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
    input: OtelTelemetryPatchInput;
  }): FeatureStateRow | null {
    const existing = this.repo.findById(params.tenantId, params.id);
    if (!existing) return null;
    const prev = JSON.parse(existing.payloadJson);
    let status = params.input.status ?? existing.status;
    const target = params.input.sloTargetAvailability;
    if (target !== undefined) {
      const window = prev.evaluation;
      const errors = window.errorSpansRetained / window.totalSpans;
      const rate = errors / Math.max(1e-6, 1 - target);
      window.errorBudgetRemaining = Number(Math.max(0, 1 - rate).toFixed(4));
      window.burnRate = Number(rate.toFixed(3));
      window.sloBreached =
        window.availability < target ||
        window.p95LatencyMs > (prev.p95ThresholdMs ?? 250);
      if (existing.status !== "degraded_fallback")
        status = window.sloBreached ? "slo_breach" : "healthy";
    }
    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: params.input.expectedVersion,
      status,
      payload: {
        ...prev,
        ...(params.input.sloTargetAvailability !== undefined
          ? { sloTargetAvailability: params.input.sloTargetAvailability }
          : {}),
        updatedBy: params.actorId,
      },
    });
    if (updated) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F11_FEATURE_ID,
        operation: "update",
        units: 1,
        latencyMs: 1,
        statusCode: 200,
      });
    }
    return updated;
  }

  softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
  }): boolean {
    const ok = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    if (ok) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F11_FEATURE_ID,
        operation: "delete",
        units: 1,
        latencyMs: 1,
        statusCode: 200,
      });
    }
    return ok;
  }

  streamSse(tenantId: string, id: string): string | null {
    const row = this.repo.findById(tenantId, id);
    if (!row) return null;
    return formatSseStream([
      {
        id: `${row.id}:v${row.version}`,
        event: F11_EVENT_TYPE,
        data: {
          id: row.id,
          status: row.status,
          version: row.version,
          auditChecksum: row.auditChecksum,
        },
      },
    ]);
  }
}
