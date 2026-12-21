import crypto from "node:crypto";
import {
  DEFAULT_MAX_PIPELINE_DURATION_MS,
  type IdorProbeCase,
  type LoadSample,
  type OpenApiEndpointContract,
  type OpenApiFieldType,
} from "./automated_contract_load_regression_ci_suite_schema";

export type SchemaDriftKind =
  | "removed_endpoint"
  | "removed_field"
  | "type_change"
  | "new_required_body"
  | "new_required_field"
  | "added_endpoint"
  | "added_optional_field";

export interface SchemaDriftChange {
  kind: SchemaDriftKind;
  endpoint: string;
  field?: string;
  baselineType?: OpenApiFieldType;
  candidateType?: OpenApiFieldType;
  message: string;
}

export interface SchemaDriftResult {
  breakingChanges: SchemaDriftChange[];
  nonBreakingChanges: SchemaDriftChange[];
  compatible: boolean;
}

function endpointKey(contract: OpenApiEndpointContract): string {
  return `${contract.method} ${contract.path}`;
}

/**
 * OpenAPI/Pact schema drift detector comparing baseline and candidate contracts.
 * Breaking changes: removed endpoint, removed field, type change, newly added required field.
 * Non-breaking changes: added endpoint, newly added optional field.
 */
export function detectSchemaDrift(
  baselineContract: readonly OpenApiEndpointContract[],
  candidateContract: readonly OpenApiEndpointContract[],
): SchemaDriftResult {
  const breakingChanges: SchemaDriftChange[] = [];
  const nonBreakingChanges: SchemaDriftChange[] = [];

  const baselineMap = new Map<string, OpenApiEndpointContract>();
  for (const endpoint of baselineContract) {
    baselineMap.set(endpointKey(endpoint), endpoint);
  }

  const candidateMap = new Map<string, OpenApiEndpointContract>();
  for (const endpoint of candidateContract) {
    candidateMap.set(endpointKey(endpoint), endpoint);
  }

  for (const [key, baseline] of baselineMap.entries()) {
    const candidate = candidateMap.get(key);
    if (!candidate) {
      breakingChanges.push({
        kind: "removed_endpoint",
        endpoint: key,
        message: `Removed endpoint ${key}.`,
      });
      continue;
    }

    if (candidate.bodyRequired && !baseline.bodyRequired) {
      breakingChanges.push({
        kind: "new_required_body",
        endpoint: key,
        message: `Request body became mandatory on ${key}.`,
      });
    }
    const baselineRequired = new Set(baseline.requiredFields);
    const candidateRequired = new Set(candidate.requiredFields);
    const baselineFields = new Set([
      ...Object.keys(baseline.fieldTypes),
      ...baseline.requiredFields,
    ]);
    const candidateFields = new Set([
      ...Object.keys(candidate.fieldTypes),
      ...candidate.requiredFields,
    ]);

    for (const field of baselineFields) {
      if (!candidateFields.has(field)) {
        breakingChanges.push({
          kind: "removed_field",
          endpoint: key,
          field,
          baselineType: baseline.fieldTypes[field],
          message: `Removed field "${field}" on ${key}.`,
        });
        continue;
      }

      const baseType = baseline.fieldTypes[field];
      const candType = candidate.fieldTypes[field];
      if (baseType && candType && baseType !== candType) {
        breakingChanges.push({
          kind: "type_change",
          endpoint: key,
          field,
          baselineType: baseType,
          candidateType: candType,
          message: `Field "${field}" type changed from "${baseType}" to "${candType}" on ${key}.`,
        });
      }
    }

    for (const field of candidateRequired) {
      if (!baselineRequired.has(field)) {
        breakingChanges.push({
          kind: "new_required_field",
          endpoint: key,
          field,
          candidateType: candidate.fieldTypes[field],
          message: `Newly added required field "${field}" on ${key}.`,
        });
      }
    }

    for (const field of candidateFields) {
      if (!baselineFields.has(field) && !candidateRequired.has(field)) {
        nonBreakingChanges.push({
          kind: "added_optional_field",
          endpoint: key,
          field,
          candidateType: candidate.fieldTypes[field],
          message: `Added optional field "${field}" on ${key}.`,
        });
      }
    }
  }

  for (const key of candidateMap.keys()) {
    if (!baselineMap.has(key)) {
      nonBreakingChanges.push({
        kind: "added_endpoint",
        endpoint: key,
        message: `Added new endpoint ${key}.`,
      });
    }
  }

  return {
    breakingChanges,
    nonBreakingChanges,
    compatible: breakingChanges.length === 0,
  };
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(seed: number | string): number {
  if (typeof seed === "number") {
    return seed >>> 0;
  }
  return crypto
    .createHash("sha256")
    .update(seed, "utf8")
    .digest()
    .readUInt32BE(0);
}

export interface GenerateIdorProbeMatrixParams {
  tenantIds: readonly string[];
  probeCount?: number;
  seed?: number | string;
  includeSameTenant?: boolean;
  observeStatus: (actorTenantId: string, resourceTenantId: string) => number;
}

/**
 * Deterministic seeded property-based IDOR probe matrix generator.
 */
export function generateIdorProbeMatrix(
  params: GenerateIdorProbeMatrixParams,
): IdorProbeCase[] {
  const uniqueTenants = Array.from(new Set(params.tenantIds)).sort();
  if (uniqueTenants.length === 0) {
    return [];
  }

  const rng = createMulberry32(hashSeed(params.seed ?? 42));
  const includeSameTenant = params.includeSameTenant ?? true;
  if (uniqueTenants.length > 64)
    throw new RangeError("Probe matrix exceeds 64 tenants");
  const observe = params.observeStatus;

  const pairs: Array<{ actorTenantId: string; resourceTenantId: string }> = [];
  for (const actorTenantId of uniqueTenants) {
    for (const resourceTenantId of uniqueTenants) {
      if (!includeSameTenant && actorTenantId === resourceTenantId) {
        continue;
      }
      pairs.push({ actorTenantId, resourceTenantId });
    }
  }

  // Fisher-Yates deterministic shuffle
  for (let i = pairs.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = pairs[i];
    pairs[i] = pairs[j];
    pairs[j] = tmp;
  }

  const count =
    params.probeCount !== undefined
      ? Math.max(0, Math.min(params.probeCount, pairs.length))
      : pairs.length;

  return pairs.slice(0, count).map(({ actorTenantId, resourceTenantId }) => {
    const isCrossTenant = actorTenantId !== resourceTenantId;
    return {
      actorTenantId,
      resourceTenantId,
      expectedStatus: isCrossTenant ? 403 : 200,
      observedStatus: observe(actorTenantId, resourceTenantId),
    };
  });
}

export interface IdorEvaluationResult {
  totalProbes: number;
  crossTenantProbes: number;
  sameTenantProbes: number;
  leaks: IdorProbeCase[];
  passed: boolean;
}

/**
 * Flags any cross-tenant probe whose observedStatus !== 403 as an IDOR leak.
 */
export function evaluateIdorProbes(
  probes: readonly IdorProbeCase[],
): IdorEvaluationResult {
  let crossTenantProbes = 0;
  let sameTenantProbes = 0;
  const leaks: IdorProbeCase[] = [];

  for (const probe of probes) {
    if (probe.actorTenantId !== probe.resourceTenantId) {
      crossTenantProbes += 1;
      if (probe.observedStatus !== 403) {
        leaks.push(probe);
      }
    } else {
      sameTenantProbes += 1;
      if (probe.observedStatus !== 200) leaks.push(probe);
    }
  }

  return {
    totalProbes: probes.length,
    crossTenantProbes,
    sameTenantProbes,
    leaks,
    passed: crossTenantProbes > 0 && sameTenantProbes > 0 && leaks.length === 0,
  };
}

export interface LoadAndSlaResult {
  sampleCount: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  avgMs: number;
  minMs: number;
  maxMs: number;
  errorCount: number;
  errorRate: number;
  pipelineDurationMs: number;
  maxPipelineDurationMs: number;
  withinPipelineSla: boolean;
}

function nearestRankPercentile(
  sortedValues: readonly number[],
  percentile: number,
): number {
  if (sortedValues.length === 0) return 0;
  const rank = Math.ceil((percentile / 100) * sortedValues.length);
  const index = Math.max(0, Math.min(sortedValues.length - 1, rank - 1));
  return sortedValues[index];
}

/**
 * Computes P50, P95, P99 latencies, error rate, and enforces
 * pipelineDurationMs < maxPipelineDurationMs (default 8 min = 480_000 ms).
 */
export function evaluateLoadAndSla(params: {
  loadSamples: readonly LoadSample[];
  pipelineDurationMs?: number;
  maxPipelineDurationMs?: number;
}): LoadAndSlaResult {
  const maxPipelineDurationMs =
    params.maxPipelineDurationMs ?? DEFAULT_MAX_PIPELINE_DURATION_MS;
  const pipelineDurationMs = params.pipelineDurationMs ?? 0;

  const sampleCount = params.loadSamples.length;
  const sortedLatencies = params.loadSamples
    .map((s) => s.latencyMs)
    .sort((a, b) => a - b);

  const totalLatency = sortedLatencies.reduce((acc, v) => acc + v, 0);
  const errorCount = params.loadSamples.filter(
    (s) => s.statusCode < 200 || s.statusCode >= 300,
  ).length;

  return {
    sampleCount,
    p50Ms: nearestRankPercentile(sortedLatencies, 50),
    p95Ms: nearestRankPercentile(sortedLatencies, 95),
    p99Ms: nearestRankPercentile(sortedLatencies, 99),
    avgMs: sampleCount === 0 ? 0 : totalLatency / sampleCount,
    minMs: sampleCount === 0 ? 0 : sortedLatencies[0],
    maxMs: sampleCount === 0 ? 0 : sortedLatencies[sampleCount - 1],
    errorCount,
    errorRate: sampleCount === 0 ? 0 : errorCount / sampleCount,
    pipelineDurationMs,
    maxPipelineDurationMs,
    withinPipelineSla: pipelineDurationMs < maxPipelineDurationMs,
  };
}
