import crypto from "node:crypto";
import type {
  OtelSpanInput,
  OtelTelemetryCreateInput,
} from "./r07_telemetry_error_usage_metering_hook_schema";

export const F11_CONTRACT = "contracts.telemetry.otel.v1" as const;

export interface SampledSpanDecision {
  traceId: string;
  spanId: string;
  sampled: boolean;
  reason:
    | "tail_error"
    | "tail_high_latency"
    | "tail_cost_anomaly"
    | "head_sampled"
    | "dropped";
}

export interface OtelSloWindowEvaluation {
  contract: typeof F11_CONTRACT;
  totalSpans: number;
  retainedSpans: number;
  droppedSpans: number;
  errorSpansRetained: number;
  highLatencySpansRetained: number;
  costAnomalySpansRetained: number;
  availability: number;
  errorBudgetRemaining: number;
  burnRate: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  p99LatencyMs: number;
  totalCostUsd: number;
  sloBreached: boolean;
  decisions: SampledSpanDecision[];
}

function deterministicTraceBucket(traceId: string): number {
  const digest = crypto.createHash("sha256").update(traceId).digest();
  const value = digest.readUInt32BE(0);
  return value / 0x100000000;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(3));
}

/**
 * Head + tail-based adaptive sampling preserving 100% of error, high-latency,
 * and cost-anomaly spans while deterministically head-sampling healthy traffic.
 */
export function evaluateAdaptiveSampling(params: {
  spans: readonly OtelSpanInput[];
  p95ThresholdMs: number;
  costAnomalyThresholdUsd: number;
  headSampleRate: number;
}): {
  decisions: SampledSpanDecision[];
  retainedSpans: number;
  droppedSpans: number;
  errorSpansRetained: number;
  highLatencySpansRetained: number;
  costAnomalySpansRetained: number;
} {
  const decisions: SampledSpanDecision[] = [];
  let retainedSpans = 0;
  let droppedSpans = 0;
  let errorSpansRetained = 0;
  let highLatencySpansRetained = 0;
  let costAnomalySpansRetained = 0;

  for (const span of params.spans) {
    const isError = span.error || span.statusCode >= 500;
    const isHighLatency = span.latencyMs >= params.p95ThresholdMs;
    const isCostAnomaly =
      params.costAnomalyThresholdUsd > 0 &&
      span.costUsd >= params.costAnomalyThresholdUsd;

    if (isError) {
      retainedSpans += 1;
      errorSpansRetained += 1;
      decisions.push({
        traceId: span.traceId,
        spanId: span.spanId,
        sampled: true,
        reason: "tail_error",
      });
    } else if (isHighLatency) {
      retainedSpans += 1;
      highLatencySpansRetained += 1;
      decisions.push({
        traceId: span.traceId,
        spanId: span.spanId,
        sampled: true,
        reason: "tail_high_latency",
      });
    } else if (isCostAnomaly) {
      retainedSpans += 1;
      costAnomalySpansRetained += 1;
      decisions.push({
        traceId: span.traceId,
        spanId: span.spanId,
        sampled: true,
        reason: "tail_cost_anomaly",
      });
    } else if (
      params.headSampleRate === 1 ||
      (params.headSampleRate > 0 &&
        deterministicTraceBucket(span.traceId) < params.headSampleRate)
    ) {
      retainedSpans += 1;
      decisions.push({
        traceId: span.traceId,
        spanId: span.spanId,
        sampled: true,
        reason: "head_sampled",
      });
    } else {
      droppedSpans += 1;
      decisions.push({
        traceId: span.traceId,
        spanId: span.spanId,
        sampled: false,
        reason: "dropped",
      });
    }
  }

  return {
    decisions,
    retainedSpans,
    droppedSpans,
    errorSpansRetained,
    highLatencySpansRetained,
    costAnomalySpansRetained,
  };
}

export function evaluateTelemetrySloWindow(
  input: OtelTelemetryCreateInput,
): OtelSloWindowEvaluation {
  const sampling = evaluateAdaptiveSampling({
    spans: input.spans,
    p95ThresholdMs: input.p95ThresholdMs,
    costAnomalyThresholdUsd: input.costAnomalyThresholdUsd,
    headSampleRate: input.headSampleRate,
  });

  const totalSpans = input.spans.length;
  const errorCount = input.spans.filter(
    (s) => s.error || s.statusCode >= 500,
  ).length;
  const availability =
    totalSpans === 0
      ? 1
      : Number(((totalSpans - errorCount) / totalSpans).toFixed(6));
  const allowedErrorRate = Math.max(1e-6, 1 - input.sloTargetAvailability);
  const actualErrorRate = totalSpans === 0 ? 0 : errorCount / totalSpans;
  const burnRate = Number((actualErrorRate / allowedErrorRate).toFixed(3));
  const errorBudgetRemaining = Number(
    Math.max(0, 1 - actualErrorRate / allowedErrorRate).toFixed(4),
  );

  const latencies = input.spans.map((s) => s.latencyMs).sort((a, b) => a - b);
  const p50LatencyMs = percentile(latencies, 50);
  const p95LatencyMs = percentile(latencies, 95);
  const p99LatencyMs = percentile(latencies, 99);
  const totalCostUsd = Number(
    input.spans.reduce((acc, s) => acc + s.costUsd, 0).toFixed(6),
  );

  const sloBreached =
    availability < input.sloTargetAvailability ||
    p95LatencyMs > input.p95ThresholdMs;

  return {
    contract: F11_CONTRACT,
    totalSpans,
    retainedSpans: sampling.retainedSpans,
    droppedSpans: sampling.droppedSpans,
    errorSpansRetained: sampling.errorSpansRetained,
    highLatencySpansRetained: sampling.highLatencySpansRetained,
    costAnomalySpansRetained: sampling.costAnomalySpansRetained,
    availability,
    errorBudgetRemaining,
    burnRate,
    p50LatencyMs,
    p95LatencyMs,
    p99LatencyMs,
    totalCostUsd,
    sloBreached,
    decisions: sampling.decisions,
  };
}
