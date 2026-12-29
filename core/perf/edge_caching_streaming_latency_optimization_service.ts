import { websiteBuilderPerfBenchmarkRunsF21 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  type FeatureStateRow,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  formatSseStream,
  TenantCircuitBreaker,
  type CloudEventEnvelope,
} from "../../src/server/prod/runtime_primitives";
import {
  evaluateLatencyReduction,
  SingleflightAdaptiveLruCache,
  type AdaptiveLruStats,
  type EdgeCacheEntry,
  type LatencyReductionReport,
} from "./edge_caching_streaming_latency_optimization_adapter";
import {
  EdgeCacheFetchRequestSchema,
  EdgeCachePolicyCreateSchema,
  EdgeCachePolicyPatchSchema,
  EdgeCachePurgeRequestSchema,
  EdgeLatencyBenchmarkSchema,
  F21_CLOUD_EVENT_TYPE,
  F21_CONTRACT,
  F21_FEATURE_ID,
  type EdgeCacheFetchRequestInput,
  type EdgeCachePolicyCreateInput,
  type EdgeCachePolicyPatchInput,
  type EdgeCachePurgeRequestInput,
  type EdgeLatencyBenchmarkInput,
} from "./edge_caching_streaming_latency_optimization_schema";

export class EdgeCachingLatencyService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly usageLedger: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly cache: SingleflightAdaptiveLruCache;

  constructor(params: {
    db: ProdDb;
    circuitBreaker?: TenantCircuitBreaker;
    maxCacheEntries?: number;
  }) {
    this.repo = new DrizzleFeatureStateRepository(
      params.db,
      websiteBuilderPerfBenchmarkRunsF21,
    );
    this.usageLedger = new DrizzleUsageLedgerRepository(params.db);
    this.circuitBreaker = params.circuitBreaker ?? new TenantCircuitBreaker();
    this.cache = new SingleflightAdaptiveLruCache(
      params.maxCacheEntries ?? 1000,
    );
  }

  createPolicy(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: EdgeCachePolicyCreateInput;
  }): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
    latencyMs: number;
  } {
    const started = performance.now();
    if (this.circuitBreaker.isOpen(params.tenantId)) {
      throw new Error("CIRCUIT_BREAKER_OPEN");
    }
    const parsed = EdgeCachePolicyCreateSchema.parse(params.input);

    const payload = {
      featureId: F21_FEATURE_ID,
      contract: F21_CONTRACT,
      actorId: params.actorId,
      policyName: parsed.policyName,
      routePattern: parsed.routePattern,
      ttlSeconds: parsed.ttlSeconds,
      staleWhileRevalidateSeconds: parsed.staleWhileRevalidateSeconds,
      maxEntries: parsed.maxEntries,
      singleflightEnabled: parsed.singleflightEnabled,
      surrogateTags: parsed.surrogateTags,
      baselineP95Ms: parsed.baselineP95Ms,
      lastBenchmark: null as LatencyReductionReport | null,
    };

    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status: "active",
      payload,
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F21_FEATURE_ID,
      operation: "edge_cache.policy.create",
      units: 1,
      latencyMs,
      statusCode: deduplicated ? 200 : 201,
    });
    this.circuitBreaker.recordSuccess(params.tenantId);
    const event = buildCloudEvent({
      type: F21_CLOUD_EVENT_TYPE,
      source: `/tenants/${params.tenantId}/core/perf`,
      subject: row.id,
      data: {
        action: "policy.created",
        policyId: row.id,
        policyName: parsed.policyName,
        deduplicated,
      },
    });
    return { row, deduplicated, event, latencyMs };
  }

  getPolicy(tenantId: string, id: string): FeatureStateRow | null {
    return this.repo.findById(tenantId, id);
  }

  listPolicies(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.repo.listByTenant(tenantId, limit);
  }

  updatePolicy(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: EdgeCachePolicyPatchInput;
  }): { row: FeatureStateRow; event: CloudEventEnvelope } {
    const started = performance.now();
    const parsed = EdgeCachePolicyPatchSchema.parse(params.input);
    const existing = this.repo.findById(params.tenantId, params.id);
    if (!existing) {
      throw new Error(`Edge cache policy not found: ${params.id}`);
    }
    const current = JSON.parse(existing.payloadJson) as Record<string, unknown>;
    const updatedPayload = {
      ...current,
      actorId: params.actorId,
      ttlSeconds: parsed.ttlSeconds ?? current.ttlSeconds,
      staleWhileRevalidateSeconds:
        parsed.staleWhileRevalidateSeconds ??
        current.staleWhileRevalidateSeconds,
      singleflightEnabled:
        parsed.singleflightEnabled ?? current.singleflightEnabled,
      surrogateTags: parsed.surrogateTags ?? current.surrogateTags,
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: updatedPayload,
    });
    if (!updated) {
      throw new OptimisticLockError(parsed.expectedVersion, existing.version);
    }
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F21_FEATURE_ID,
      operation: "edge_cache.policy.update",
      units: 1,
      latencyMs,
      statusCode: 200,
    });
    const event = buildCloudEvent({
      type: F21_CLOUD_EVENT_TYPE,
      source: `/tenants/${params.tenantId}/core/perf`,
      subject: updated.id,
      data: {
        action: "policy.updated",
        policyId: updated.id,
        version: updated.version,
      },
    });
    return { row: updated, event };
  }

  softDeletePolicy(params: { tenantId: string; actorId: string; id: string }): {
    deleted: boolean;
  } {
    const started = performance.now();
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F21_FEATURE_ID,
      operation: "edge_cache.policy.delete",
      units: 1,
      latencyMs,
      statusCode: deleted ? 200 : 404,
    });
    return { deleted };
  }

  async fetchCached(params: {
    tenantId: string;
    actorId: string;
    input: EdgeCacheFetchRequestInput;
    loader?: () => Promise<unknown>;
  }): Promise<{
    entry: EdgeCacheEntry;
    cacheStatus: "HIT" | "MISS" | "COALESCED";
    stats: AdaptiveLruStats;
  }> {
    const started = performance.now();
    const parsed = EdgeCacheFetchRequestSchema.parse(params.input);
    const result = await this.cache.fetchSingleflight({
      tenantId: params.tenantId,
      rawKey: parsed.cacheKey,
      ttlSeconds: parsed.ttlSeconds,
      surrogateTags: parsed.surrogateTags,
      loader: params.loader ?? (async () => parsed.payload),
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F21_FEATURE_ID,
      operation: `edge_cache.fetch.${result.cacheStatus.toLowerCase()}`,
      units: 1,
      latencyMs,
      statusCode: 200,
    });
    return {
      entry: result.entry,
      cacheStatus: result.cacheStatus,
      stats: this.cache.stats(),
    };
  }

  purgeByTag(params: {
    tenantId: string;
    actorId: string;
    input: EdgeCachePurgeRequestInput;
  }): { purgedCount: number; event: CloudEventEnvelope } {
    const parsed = EdgeCachePurgeRequestSchema.parse(params.input);
    const purgedCount = this.cache.purgeBySurrogateTag(
      params.tenantId,
      parsed.surrogateTag,
    );
    const event = buildCloudEvent({
      type: F21_CLOUD_EVENT_TYPE,
      source: `/tenants/${params.tenantId}/core/perf`,
      subject: parsed.surrogateTag,
      data: {
        action: "cache.purged",
        surrogateTag: parsed.surrogateTag,
        purgedCount,
      },
    });
    return { purgedCount, event };
  }

  recordBenchmark(params: {
    tenantId: string;
    actorId: string;
    input: EdgeLatencyBenchmarkInput;
  }): {
    row: FeatureStateRow;
    report: LatencyReductionReport;
    event: CloudEventEnvelope;
  } {
    const parsed = EdgeLatencyBenchmarkSchema.parse(params.input);
    const existing = this.repo.findById(params.tenantId, parsed.policyId);
    if (!existing) {
      throw new Error(`Edge cache policy not found: ${parsed.policyId}`);
    }
    const report = evaluateLatencyReduction({
      baselineP95Ms: parsed.baselineP95Ms,
      measuredSamplesMs: parsed.measuredSamplesMs,
      targetReductionPercent: 40,
    });
    const current = JSON.parse(existing.payloadJson) as Record<string, unknown>;
    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: existing.id,
      expectedVersion: existing.version,
      payload: {
        ...current,
        lastBenchmark: report,
      },
    });
    if (!updated) {
      throw new OptimisticLockError(existing.version, existing.version + 1);
    }
    const event = buildCloudEvent({
      type: F21_CLOUD_EVENT_TYPE,
      source: `/tenants/${params.tenantId}/core/perf`,
      subject: updated.id,
      data: {
        action: "benchmark.recorded",
        policyId: updated.id,
        reductionPercent: report.reductionPercent,
        meetsSlaTarget: report.meetsSlaTarget,
      },
    });
    return { row: updated, report, event };
  }

  streamSse(tenantId: string, id: string): string {
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      return formatSseStream([
        {
          id: `${id}-missing`,
          event: "perf.not_found",
          data: { tenantId, id, featureId: F21_FEATURE_ID },
        },
      ]);
    }
    return formatSseStream([
      {
        id: `${row.id}-v${row.version}`,
        event: "perf.policy.state",
        data: {
          id: row.id,
          tenantId: row.tenantId,
          status: row.status,
          version: row.version,
          cacheStats: this.cache.stats(),
        },
      },
    ]);
  }
}
