import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderOrgPatternMemoryF78 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleMemoryEntryRepository,
  DrizzleUsageLedgerRepository,
  type FeatureRecord,
  type FeatureStateTable,
  type MemoryEntryRow,
  OptimisticLockError,
  type ProdDb,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  buildSynergySources,
  computeQuarterDistance,
  type CreateOrgMemoryConfigInput,
  CreateOrgMemoryConfigSchema,
  detectSecretLiteral,
  ORG_PATTERN_MEMORY_FEATURE_ID,
  type OrgMemoryConfigPayload,
  OrgPatternMemoryNotFoundError,
  OrgPatternMemoryValidationError,
  type RememberPatternInput,
  RememberPatternSchema,
  type UpdateOrgMemoryConfigInput,
  UpdateOrgMemoryConfigSchema,
} from "./org_pattern_memory_contracts";

export { OptimisticLockError };

export interface RememberPatternResult {
  entry: MemoryEntryRow;
  buildPassDeltaPct: number;
  meetsThirtyPctLift: boolean;
  deprecated: boolean;
  fewShotEligible: boolean;
  synergySources: string[];
  entrySha256: string;
  latencyMs: number;
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

export class OrgPatternMemoryService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly entries: DrizzleMemoryEntryRepository;
  private readonly usage: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderOrgPatternMemoryF78 as unknown as FeatureStateTable,
    );
    this.entries = new DrizzleMemoryEntryRepository(db);
    this.usage = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createConfig(
    tenantId: string,
    actorId: string,
    rawInput: CreateOrgMemoryConfigInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<OrgMemoryConfigPayload>; replayed: boolean } {
    const parsed = CreateOrgMemoryConfigSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f78_${crypto.randomUUID()}`;
    const payload: OrgMemoryConfigPayload = {
      name: parsed.name,
      orgNamespace: parsed.orgNamespace,
      currentQuarter: parsed.currentQuarter,
      maxAgeQuarters: parsed.maxAgeQuarters,
      baselineBuildPassRate: parsed.baselineBuildPassRate,
      enableR24HybridRag: parsed.enableR24HybridRag,
      enableR16TelemetryFeedback: parsed.enableR16TelemetryFeedback,
      enableR42MultiHop: parsed.enableR42MultiHop,
      patternCount: 0,
      activePatternCount: 0,
      deprecatedPatternCount: 0,
      lastRecordedQuarter: null,
      deletedAt: null,
      lastBuildPassDeltaPct: null,
    };
    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: idemKey,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });
    if (!deduplicated) {
      this.usage.record({
        tenantId,
        actorId,
        featureId: ORG_PATTERN_MEMORY_FEATURE_ID,
        operation: "create_org_memory_config",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }
    return {
      record: toFeatureRecord<OrgMemoryConfigPayload>(row),
      replayed: deduplicated,
    };
  }

  listConfigs(tenantId: string): FeatureRecord<OrgMemoryConfigPayload>[] {
    return this.repo
      .listByTenant(tenantId)
      .map((row) => toFeatureRecord<OrgMemoryConfigPayload>(row));
  }

  getConfig(
    tenantId: string,
    id: string,
  ): FeatureRecord<OrgMemoryConfigPayload> {
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      throw new OrgPatternMemoryNotFoundError(id);
    }
    return toFeatureRecord<OrgMemoryConfigPayload>(row);
  }

  updateConfig(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateOrgMemoryConfigInput,
  ): FeatureRecord<OrgMemoryConfigPayload> {
    const parsed = UpdateOrgMemoryConfigSchema.parse(rawInput);
    const existing = this.getConfig(tenantId, id);
    const t0 = performance.now();
    const nextPayload: OrgMemoryConfigPayload = {
      ...existing.payload,
      name: parsed.name ?? existing.payload.name,
      orgNamespace: parsed.orgNamespace ?? existing.payload.orgNamespace,
      currentQuarter: parsed.currentQuarter ?? existing.payload.currentQuarter,
      maxAgeQuarters: parsed.maxAgeQuarters ?? existing.payload.maxAgeQuarters,
      baselineBuildPassRate:
        parsed.baselineBuildPassRate ?? existing.payload.baselineBuildPassRate,
      enableR24HybridRag:
        parsed.enableR24HybridRag ?? existing.payload.enableR24HybridRag,
      enableR16TelemetryFeedback:
        parsed.enableR16TelemetryFeedback ??
        existing.payload.enableR16TelemetryFeedback,
      enableR42MultiHop:
        parsed.enableR42MultiHop ?? existing.payload.enableR42MultiHop,
    };
    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion ?? existing.version,
      status: parsed.status ?? existing.status,
      payload: nextPayload,
      nowMs: this.nowMs(),
    });
    if (!updated) {
      throw new OrgPatternMemoryNotFoundError(id);
    }
    this.usage.record({
      tenantId,
      actorId,
      featureId: ORG_PATTERN_MEMORY_FEATURE_ID,
      operation: "update_org_memory_config",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });
    return toFeatureRecord<OrgMemoryConfigPayload>(updated);
  }

  deleteConfig(tenantId: string, actorId: string, id: string): boolean {
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });
    if (!deleted) {
      throw new OrgPatternMemoryNotFoundError(id);
    }
    this.usage.record({
      tenantId,
      actorId,
      featureId: ORG_PATTERN_MEMORY_FEATURE_ID,
      operation: "delete_org_memory_config",
      units: 1,
      latencyMs: 1,
      statusCode: 200,
      nowMs: this.nowMs(),
    });
    return true;
  }

  rememberPattern(
    tenantId: string,
    actorId: string,
    memoryId: string,
    rawInput: RememberPatternInput,
  ): RememberPatternResult {
    const config = this.getConfig(tenantId, memoryId);
    const parsed = RememberPatternSchema.parse(rawInput);
    const t0 = performance.now();

    const secretHit = detectSecretLiteral(parsed.componentSnippet);
    if (secretHit) {
      throw new OrgPatternMemoryValidationError(
        `Component snippet rejected: detected secret-like literal (${secretHit}).`,
      );
    }

    this.breaker.recordSuccess(tenantId);

    const buildPassDeltaPct = Number(
      (
        parsed.observedBuildPassRate - config.payload.baselineBuildPassRate
      ).toFixed(2),
    );
    const quarterDiff = computeQuarterDistance(
      parsed.recordedQuarter,
      config.payload.currentQuarter,
    );
    const deprecated = quarterDiff >= config.payload.maxAgeQuarters;
    const synergySources = buildSynergySources(config.payload);
    const entrySha256 = sha256Hex(
      `${memoryId}:${parsed.patternKey}:${parsed.recordedQuarter}:${parsed.componentSnippet}`,
    );
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));

    const entry = this.entries.record({
      tenantId,
      memoryId,
      patternKey: parsed.patternKey,
      buildPassDeltaPct,
      deprecated,
      quarterTag: parsed.recordedQuarter,
      entrySha256,
      nowMs: this.nowMs(),
    });

    this.usage.record({
      tenantId,
      actorId,
      featureId: ORG_PATTERN_MEMORY_FEATURE_ID,
      operation: "remember_pattern",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return {
      entry,
      buildPassDeltaPct,
      meetsThirtyPctLift: buildPassDeltaPct >= 30,
      deprecated,
      fewShotEligible: !deprecated && buildPassDeltaPct >= 0,
      synergySources,
      entrySha256,
      latencyMs,
    };
  }

  listEntries(
    tenantId: string,
    memoryId: string,
    limit = 100,
  ): MemoryEntryRow[] {
    this.getConfig(tenantId, memoryId);
    return this.entries.listByMemory(tenantId, memoryId, limit);
  }
}
