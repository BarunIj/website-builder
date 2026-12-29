import { websiteBuilderExperimentAssignmentsF25 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleFlagExposureRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  type FeatureStateRow,
  type FeatureStateTable,
  type FlagExposureRow,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  formatSseStream,
  sha256Checksum,
  TenantCircuitBreaker,
  type CloudEventEnvelope,
} from "../../src/server/prod/runtime_primitives";
import { evaluateFlagDecision } from "./r16_feature_flags_controlled_rollout_sdk_adapter";
import {
  CLOUDEVENT_TYPE,
  CONTRACT_ID,
  CONTRACT_SCHEMA,
  EvaluateFlagSchema,
  FEATURE_ID,
  FeatureFlagCreateSchema,
  FeatureFlagPatchSchema,
  type EvaluateFlagInput,
  type FeatureFlagConfig,
  type FeatureFlagCreateInput,
  type FeatureFlagPatchInput,
} from "./r16_feature_flags_controlled_rollout_sdk_schema";

export {
  OptimisticLockError,
  OptimisticLockError as OptimisticLockConflictError,
};

export interface FeatureFlagRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  status: string;
  config: FeatureFlagConfig;
  auditChecksum: string;
  version: number;
  deletedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface FeatureFlagMutationResult {
  flag: FeatureFlagRecord;
  deduplicated?: boolean;
  event: CloudEventEnvelope<Record<string, unknown>>;
}

export interface EvaluateFlagResult {
  flagId: string;
  flagKey: string;
  variant: string;
  bucket: number;
  ruleMatched: string;
  evaluationLatencyMs: number;
  exposure: FlagExposureRow | null;
  deduplicated: boolean;
  event: CloudEventEnvelope<Record<string, unknown>>;
}

export interface R16FeatureFlagsServiceOptions {
  db: ProdDb;
  circuitBreaker?: TenantCircuitBreaker;
}

export class R16FeatureFlagsService {
  private readonly stateRepo: DrizzleFeatureStateRepository;
  private readonly exposureRepo: DrizzleFlagExposureRepository;
  private readonly usageLedger: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly eventsByFlag = new Map<
    string,
    CloudEventEnvelope<Record<string, unknown>>[]
  >();

  constructor(options: R16FeatureFlagsServiceOptions) {
    this.stateRepo = new DrizzleFeatureStateRepository(
      options.db,
      websiteBuilderExperimentAssignmentsF25 as unknown as FeatureStateTable,
    );
    this.exposureRepo = new DrizzleFlagExposureRepository(options.db);
    this.usageLedger = new DrizzleUsageLedgerRepository(options.db);
    this.circuitBreaker = options.circuitBreaker ?? new TenantCircuitBreaker();
  }

  private eventKey(tenantId: string, flagId: string): string {
    return `${tenantId}:${flagId}`;
  }

  private toRecord(row: FeatureStateRow): FeatureFlagRecord {
    const config = FeatureFlagCreateSchema.parse(JSON.parse(row.payloadJson));
    return {
      id: row.id,
      tenantId: row.tenantId,
      idempotencyKey: row.idempotencyKey,
      status: row.status,
      config,
      auditChecksum: row.auditChecksum,
      version: row.version,
      deletedAt: row.deletedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private emitEvent(params: {
    tenantId: string;
    flagId: string;
    subject: string;
    data: Record<string, unknown>;
    nowMs?: number;
  }): CloudEventEnvelope<Record<string, unknown>> {
    const event = buildCloudEvent<Record<string, unknown>>({
      type: CLOUDEVENT_TYPE,
      source: `/atelier/r36/f25/tenants/${params.tenantId}/flags/${params.flagId}`,
      subject: params.subject,
      data: {
        featureId: FEATURE_ID,
        contractId: CONTRACT_ID,
        contractSchema: CONTRACT_SCHEMA,
        tenantId: params.tenantId,
        flagId: params.flagId,
        ...params.data,
      },
      nowMs: params.nowMs,
    });
    const key = this.eventKey(params.tenantId, params.flagId);
    const list = this.eventsByFlag.get(key) ?? [];
    list.push(event);
    this.eventsByFlag.set(key, list);
    return event;
  }

  private assertCircuitClosed(tenantId: string): void {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error(`Circuit breaker is open for tenant ${tenantId}`);
    }
  }

  createFlag(params: {
    tenantId: string;
    actorId?: string;
    idempotencyKey: string;
    input: FeatureFlagCreateInput;
    nowMs?: number;
  }): FeatureFlagMutationResult {
    this.assertCircuitClosed(params.tenantId);
    const parsed = FeatureFlagCreateSchema.parse(params.input);
    const startMs = performance.now();

    const { row, deduplicated } = this.stateRepo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status: "active",
      payload: parsed,
      nowMs: params.nowMs,
    });
    const flag = this.toRecord(row);
    const latencyMs = Math.max(0, Math.round(performance.now() - startMs));

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId ?? "system",
      featureId: FEATURE_ID,
      operation: "flag.create",
      units: 1,
      latencyMs,
      statusCode: deduplicated ? 200 : 201,
      nowMs: params.nowMs,
    });
    this.circuitBreaker.recordSuccess(params.tenantId);

    const event = this.emitEvent({
      tenantId: params.tenantId,
      flagId: flag.id,
      subject: `flag/${flag.config.flagKey}`,
      data: {
        action: deduplicated ? "flag.create.deduplicated" : "flag.created",
        flagKey: flag.config.flagKey,
        version: flag.version,
        killSwitch: flag.config.killSwitch,
      },
      nowMs: params.nowMs,
    });

    return { flag, deduplicated, event };
  }

  getFlag(tenantId: string, id: string): FeatureFlagRecord | null {
    const row = this.stateRepo.findById(tenantId, id);
    return row ? this.toRecord(row) : null;
  }

  listFlags(tenantId: string, limit = 50): FeatureFlagRecord[] {
    return this.stateRepo
      .listByTenant(tenantId, limit)
      .map((row) => this.toRecord(row));
  }

  updateFlag(params: {
    tenantId: string;
    actorId?: string;
    id: string;
    patch: FeatureFlagPatchInput;
    nowMs?: number;
  }): FeatureFlagMutationResult | null {
    this.assertCircuitClosed(params.tenantId);
    const parsed = FeatureFlagPatchSchema.parse(params.patch);
    const existing = this.getFlag(params.tenantId, params.id);
    if (!existing) {
      return null;
    }

    const nextConfig: FeatureFlagConfig = {
      flagKey: existing.config.flagKey,
      description: parsed.description ?? existing.config.description,
      killSwitch: parsed.killSwitch ?? existing.config.killSwitch,
      defaultVariant: parsed.defaultVariant ?? existing.config.defaultVariant,
      variants: parsed.variants ?? existing.config.variants,
      targetingRules: parsed.targetingRules ?? existing.config.targetingRules,
    };

    const startMs = performance.now();
    const updatedRow = this.stateRepo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status,
      payload: nextConfig,
      nowMs: params.nowMs,
    });
    if (!updatedRow) {
      return null;
    }

    const flag = this.toRecord(updatedRow);
    const latencyMs = Math.max(0, Math.round(performance.now() - startMs));
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId ?? "system",
      featureId: FEATURE_ID,
      operation: "flag.update",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: params.nowMs,
    });
    this.circuitBreaker.recordSuccess(params.tenantId);

    const event = this.emitEvent({
      tenantId: params.tenantId,
      flagId: flag.id,
      subject: `flag/${flag.config.flagKey}`,
      data: {
        action: "flag.updated",
        flagKey: flag.config.flagKey,
        version: flag.version,
        status: flag.status,
        killSwitch: flag.config.killSwitch,
      },
      nowMs: params.nowMs,
    });

    return { flag, event };
  }

  softDeleteFlag(params: {
    tenantId: string;
    actorId?: string;
    id: string;
    nowMs?: number;
  }): { deleted: boolean } {
    this.assertCircuitClosed(params.tenantId);
    const existing = this.getFlag(params.tenantId, params.id);
    const startMs = performance.now();
    const deleted = this.stateRepo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
      nowMs: params.nowMs,
    });

    if (deleted && existing) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startMs));
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId ?? "system",
        featureId: FEATURE_ID,
        operation: "flag.delete",
        units: 1,
        latencyMs,
        statusCode: 200,
        nowMs: params.nowMs,
      });
      this.emitEvent({
        tenantId: params.tenantId,
        flagId: existing.id,
        subject: `flag/${existing.config.flagKey}`,
        data: {
          action: "flag.deleted",
          flagKey: existing.config.flagKey,
        },
        nowMs: params.nowMs,
      });
    }

    return { deleted };
  }

  evaluateFlag(params: {
    tenantId: string;
    actorId?: string;
    input: EvaluateFlagInput;
    nowMs?: number;
  }): EvaluateFlagResult {
    this.assertCircuitClosed(params.tenantId);
    const parsed = EvaluateFlagSchema.parse(params.input);

    const flags = this.listFlags(params.tenantId, 500);
    const flag = flags.find(
      (candidate) => candidate.config.flagKey === parsed.flagKey,
    );
    if (!flag) {
      throw new Error(
        `Feature flag "${parsed.flagKey}" not found for tenant "${params.tenantId}"`,
      );
    }

    const decision = evaluateFlagDecision(flag.config, {
      tenantId: params.tenantId,
      subjectKey: parsed.subjectKey,
      attributes: parsed.attributes,
    });

    let exposureRow: FlagExposureRow | null = null;
    let deduplicated = false;
    if (parsed.recordExposure) {
      const idempotencyKey =
        parsed.idempotencyKey ??
        sha256Checksum({
          tenantId: params.tenantId,
          flagKey: parsed.flagKey,
          subjectKey: parsed.subjectKey,
          variant: decision.variant,
          bucket: decision.bucket,
          ruleMatched: decision.ruleMatched,
        });
      const recorded = this.exposureRepo.recordExposure({
        tenantId: params.tenantId,
        flagKey: parsed.flagKey,
        subjectKey: parsed.subjectKey,
        variant: decision.variant,
        bucket: decision.bucket,
        ruleMatched: decision.ruleMatched,
        idempotencyKey,
        nowMs: params.nowMs,
      });
      exposureRow = recorded.row;
      deduplicated = recorded.deduplicated;
    }

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId ?? "system",
      featureId: FEATURE_ID,
      operation: "flag.evaluate",
      units: 1,
      latencyMs: Math.round(decision.evaluationLatencyMs),
      statusCode: 200,
      nowMs: params.nowMs,
    });
    this.circuitBreaker.recordSuccess(params.tenantId);

    const event = this.emitEvent({
      tenantId: params.tenantId,
      flagId: flag.id,
      subject: `flag/${parsed.flagKey}/subject/${parsed.subjectKey}`,
      data: {
        action: "flag.evaluated",
        flagKey: parsed.flagKey,
        subjectKey: parsed.subjectKey,
        variant: decision.variant,
        bucket: decision.bucket,
        ruleMatched: decision.ruleMatched,
        evaluationLatencyMs: decision.evaluationLatencyMs,
        exposureRecorded: Boolean(exposureRow),
        exposureDeduplicated: deduplicated,
      },
      nowMs: params.nowMs,
    });

    return {
      flagId: flag.id,
      flagKey: parsed.flagKey,
      variant: decision.variant,
      bucket: decision.bucket,
      ruleMatched: decision.ruleMatched,
      evaluationLatencyMs: decision.evaluationLatencyMs,
      exposure: exposureRow,
      deduplicated,
      event,
    };
  }

  listExposures(
    tenantId: string,
    flagKey: string,
    limit = 500,
  ): FlagExposureRow[] {
    return this.exposureRepo.listByFlag(tenantId, flagKey, limit);
  }

  streamSse(tenantId: string, id: string): string {
    const flag = this.getFlag(tenantId, id);
    if (!flag) {
      return "";
    }

    const recordedEvents =
      this.eventsByFlag.get(this.eventKey(tenantId, id)) ?? [];
    const snapshotEvent = {
      event: "snapshot",
      id: `${flag.id}-v${flag.version}`,
      data: {
        featureId: FEATURE_ID,
        contractId: CONTRACT_ID,
        contractSchema: CONTRACT_SCHEMA,
        flagId: flag.id,
        flagKey: flag.config.flagKey,
        status: flag.status,
        version: flag.version,
        killSwitch: flag.config.killSwitch,
      },
    };

    return formatSseStream([
      snapshotEvent,
      ...recordedEvents.map((ev) => ({
        event: ev.type,
        id: ev.id,
        data: ev,
      })),
    ]);
  }
}
