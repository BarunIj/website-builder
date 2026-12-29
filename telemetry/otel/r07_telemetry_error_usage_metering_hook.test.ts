import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../../src/db/prod_schema";
import {
  createProdSqliteDb,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { evaluateAdaptiveSampling } from "./r07_telemetry_error_usage_metering_hook_adapter";
import { R07TelemetryErrorUsageMeteringService } from "./r07_telemetry_error_usage_metering_hook_service";

describe("R36-F11 R07 Telemetry, Error & Usage Metering Hook (100% Production Depth)", () => {
  let db: ProdDb;
  let service: R07TelemetryErrorUsageMeteringService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new R07TelemetryErrorUsageMeteringService(
      new DrizzleFeatureStateRepository(
        db,
        schema.websiteBuilderTelemetrySloWindowsF11,
      ),
      new DrizzleUsageLedgerRepository(db),
    );
  });

  afterEach(() => {
    db.$client.close();
  });

  it("preserves 100% of error, high-latency, and cost-anomaly spans while deterministically head-sampling healthy traffic", () => {
    const spans = [
      {
        traceId: "trace-error-0001",
        spanId: "sp-err",
        operation: "POST /deploy",
        statusCode: 500,
        latencyMs: 42,
        costUsd: 0.01,
        error: true,
      },
      {
        traceId: "trace-slow-0002",
        spanId: "sp-slow",
        operation: "GET /search",
        statusCode: 200,
        latencyMs: 620,
        costUsd: 0.01,
        error: false,
      },
      {
        traceId: "trace-cost-0003",
        spanId: "sp-cost",
        operation: "POST /ai-router",
        statusCode: 200,
        latencyMs: 80,
        costUsd: 0.85,
        error: false,
      },
      ...Array.from({ length: 40 }, (_, i) => ({
        traceId: `trace-healthy-${String(i).padStart(4, "0")}`,
        spanId: `sp-ok-${i}`,
        operation: "GET /health",
        statusCode: 200,
        latencyMs: 12,
        costUsd: 0.001,
        error: false,
      })),
    ];

    const res = evaluateAdaptiveSampling({
      spans,
      p95ThresholdMs: 250,
      costAnomalyThresholdUsd: 0.25,
      headSampleRate: 0.1,
    });

    expect(res.errorSpansRetained).toBe(1);
    expect(res.highLatencySpansRetained).toBe(1);
    expect(res.costAnomalySpansRetained).toBe(1);
    expect(res.droppedSpans).toBeGreaterThan(20);
    expect(res.decisions[0].reason).toBe("tail_error");
    expect(res.decisions[1].reason).toBe("tail_high_latency");
    expect(res.decisions[2].reason).toBe("tail_cost_anomaly");
  });

  it("computes SLO availability, burn rate, error budget, and flags slo_breach accurately", () => {
    const res = service.create({
      tenantId: "tenant_alpha",
      actorId: "alice",
      idempotencyKey: "idem-f11-slo-1",
      input: {
        serviceName: "website-builder-api",
        windowLabel: "5m",
        sloTargetAvailability: 0.99,
        p95ThresholdMs: 200,
        costAnomalyThresholdUsd: 0.25,
        headSampleRate: 0.1,
        spans: [
          {
            traceId: "trace-fail-0001",
            spanId: "sp-1",
            operation: "POST /codegen",
            statusCode: 503,
            latencyMs: 320,
            costUsd: 0.05,
            error: true,
          },
          {
            traceId: "trace-ok-0002",
            spanId: "sp-2",
            operation: "GET /projects",
            statusCode: 200,
            latencyMs: 25,
            costUsd: 0.001,
            error: false,
          },
        ],
      },
    });

    expect(res.deduplicated).toBe(false);
    expect(res.row.status).toBe("slo_breach");
    const payload = JSON.parse(res.row.payloadJson) as {
      contract: string;
      evaluation: {
        sloBreached: boolean;
        burnRate: number;
        availability: number;
      };
    };
    expect(payload.contract).toBe("contracts.telemetry.otel.v1");
    expect(payload.evaluation.sloBreached).toBe(true);
    expect(payload.evaluation.availability).toBe(0.5);
    expect(payload.evaluation.burnRate).toBeGreaterThan(1);
  });

  it("uses under 1.5% of one CPU core at 500 spans/s, with degraded fallback and SSE", () => {
    const spans = Array.from({ length: 500 }, (_, i) => ({
      traceId: `trace-bench-${String(i).padStart(5, "0")}`,
      spanId: `sp-${i}`,
      operation: "GET /api/v2/projects",
      statusCode: i % 100 === 0 ? 500 : 200,
      latencyMs: 10 + (i % 50),
      costUsd: 0.002,
      error: i % 100 === 0,
    }));

    const sample = () =>
      service.sampleBatch({
        tenantId: "tenant_alpha",
        actorId: "alice",
        input: {
          spans,
          p95ThresholdMs: 250,
          costAnomalyThresholdUsd: 0.25,
          headSampleRate: 0.1,
        },
      });
    // Budget 15 ms of CPU per second at 500 spans/s, including ledger writes.
    // A wall clock also counts time spent descheduled on a shared runner.
    const t0 = performance.now();
    const sampled = sample();
    const elapsedMs = performance.now() - t0;
    const rounds = 20;
    const start = process.cpuUsage();
    for (let i = 0; i < rounds; i++) sample();
    const cpu = process.cpuUsage(start);
    const cpuPct = (cpu.user + cpu.system) / (rounds * 10000);
    expect(cpuPct).toBeLessThan(1.5);
    expect(sampled.errorSpansRetained).toBe(5);
    expect(elapsedMs).toBeLessThan(150);

    const deg = service.create({
      tenantId: "tenant_alpha",
      actorId: "alice",
      idempotencyKey: "idem-f11-deg",
      input: {
        serviceName: "website-builder-api",
        windowLabel: "5m",
        sloTargetAvailability: 0.999,
        p95ThresholdMs: 250,
        costAnomalyThresholdUsd: 0.25,
        headSampleRate: 0.1,
        spans: [spans[0]],
        simulateDegraded: true,
      },
    });
    expect(deg.degraded).toBe(true);
    expect(deg.row.status).toBe("degraded_fallback");
    expect(service.streamSse("tenant_alpha", deg.row.id)).toContain(
      "com.atelier.r36.r07_telemetry_error_usage_metering_hook.v1",
    );
  });
});
