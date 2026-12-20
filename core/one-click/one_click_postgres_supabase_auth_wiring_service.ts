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
  buildDeterministicRlsPolicies,
  DefaultOneClickWiringAdapter,
  type OneClickWiringAdapter,
  type OneClickWiringPlan,
  WiringEncryptionKeyError,
} from "./one_click_postgres_supabase_auth_wiring_adapter";
import {
  ONE_CLICK_WIRING_CLOUD_EVENT_TYPE,
  ONE_CLICK_WIRING_FEATURE_ID,
  OneClickWiringCreateSchema,
  OneClickWiringPatchSchema,
  type OneClickWiringStatus,
} from "./one_click_postgres_supabase_auth_wiring_schema";

const CLOUD_EVENT_SOURCE =
  "/atelier/core/one-click/postgres-supabase-auth-wiring" as const;

export interface OneClickWiringServiceOptions {
  encryptionKey?: string;
  adapter?: OneClickWiringAdapter;
  breaker?: TenantCircuitBreaker;
}

export interface OneClickWiringRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  status: OneClickWiringStatus;
  plan: OneClickWiringPlan;
  auditChecksum: string;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface OneClickWiringMutationResult {
  record: OneClickWiringRecord;
  deduplicated: boolean;
  cloudEvent: CloudEventEnvelope<{
    featureId: typeof ONE_CLICK_WIRING_FEATURE_ID;
    tenantId: string;
    actorId: string;
    recordId: string;
    status: OneClickWiringStatus;
    version: number;
    planChecksum: string;
    degraded: boolean;
  }>;
}

export interface OneClickWiringUpdateResult {
  record: OneClickWiringRecord;
  cloudEvent: CloudEventEnvelope<{
    featureId: typeof ONE_CLICK_WIRING_FEATURE_ID;
    tenantId: string;
    actorId: string;
    recordId: string;
    status: OneClickWiringStatus;
    version: number;
    planChecksum: string;
  }>;
}

export interface OneClickWiringDeleteResult {
  deleted: boolean;
  cloudEvent: CloudEventEnvelope<{
    featureId: typeof ONE_CLICK_WIRING_FEATURE_ID;
    tenantId: string;
    actorId: string;
    recordId: string;
    deleted: true;
  }> | null;
}

function hydrateRecord(row: FeatureStateRow): OneClickWiringRecord {
  const plan = JSON.parse(row.payloadJson) as OneClickWiringPlan;
  return {
    id: row.id,
    tenantId: row.tenantId,
    idempotencyKey: row.idempotencyKey,
    status: row.status as OneClickWiringStatus,
    plan,
    auditChecksum: row.auditChecksum,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class OneClickPostgresSupabaseAuthWiringService {
  private readonly adapter: OneClickWiringAdapter;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    options: OneClickWiringServiceOptions = {},
  ) {
    this.adapter =
      options.adapter ??
      new DefaultOneClickWiringAdapter(options.encryptionKey);
    this.breaker = options.breaker ?? new TenantCircuitBreaker();
  }

  async create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: unknown;
    nowMs?: number;
  }): Promise<OneClickWiringMutationResult> {
    const startedMs = Date.now();
    const parsed = OneClickWiringCreateSchema.parse(params.input);

    const existing = this.repo.findByIdempotencyKey(
      params.tenantId,
      params.idempotencyKey,
    );
    if (existing) {
      const record = hydrateRecord(existing);
      const cloudEvent = buildCloudEvent({
        type: ONE_CLICK_WIRING_CLOUD_EVENT_TYPE,
        source: CLOUD_EVENT_SOURCE,
        subject: record.id,
        nowMs: params.nowMs,
        data: {
          featureId: ONE_CLICK_WIRING_FEATURE_ID,
          tenantId: params.tenantId,
          actorId: params.actorId,
          recordId: record.id,
          status: record.status,
          version: record.version,
          planChecksum: record.plan.planChecksum,
          degraded: record.plan.degraded,
        },
      });
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: ONE_CLICK_WIRING_FEATURE_ID,
        operation: "create_deduplicated",
        units: 1,
        latencyMs: Math.max(0, Date.now() - startedMs),
        statusCode: 200,
        nowMs: params.nowMs,
      });
      return { record, deduplicated: true, cloudEvent };
    }

    let plan: OneClickWiringPlan;
    let status: OneClickWiringStatus;

    if (this.breaker.isOpen(params.tenantId)) {
      plan = this.adapter.buildFallbackPlan({
        tenantId: params.tenantId,
        input: parsed,
      });
      status = "degraded_fallback";
    } else {
      try {
        plan = await this.adapter.planAndWire({
          tenantId: params.tenantId,
          input: parsed,
        });
        this.breaker.recordSuccess(params.tenantId);
        status = "wired";
      } catch (err) {
        if (err instanceof WiringEncryptionKeyError) {
          this.usageLedger.record({
            tenantId: params.tenantId,
            actorId: params.actorId,
            featureId: ONE_CLICK_WIRING_FEATURE_ID,
            operation: "create_failed_key",
            units: 1,
            latencyMs: Math.max(0, Date.now() - startedMs),
            statusCode: 500,
            nowMs: params.nowMs,
          });
          throw err;
        }
        this.breaker.recordFailure(params.tenantId);
        plan = this.adapter.buildFallbackPlan({
          tenantId: params.tenantId,
          input: parsed,
        });
        status = "degraded_fallback";
      }
    }

    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload: plan,
      nowMs: params.nowMs,
    });

    const record = hydrateRecord(row);
    const cloudEvent = buildCloudEvent({
      type: ONE_CLICK_WIRING_CLOUD_EVENT_TYPE,
      source: CLOUD_EVENT_SOURCE,
      subject: record.id,
      nowMs: params.nowMs,
      data: {
        featureId: ONE_CLICK_WIRING_FEATURE_ID,
        tenantId: params.tenantId,
        actorId: params.actorId,
        recordId: record.id,
        status: record.status,
        version: record.version,
        planChecksum: record.plan.planChecksum,
        degraded: record.plan.degraded,
      },
    });

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: ONE_CLICK_WIRING_FEATURE_ID,
      operation: status === "degraded_fallback" ? "create_degraded" : "create",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startedMs),
      statusCode: 201,
      nowMs: params.nowMs,
    });

    return { record, deduplicated, cloudEvent };
  }

  list(params: {
    tenantId: string;
    actorId: string;
    limit?: number;
    nowMs?: number;
  }): OneClickWiringRecord[] {
    const startedMs = Date.now();
    const rows = this.repo.listByTenant(params.tenantId, params.limit);
    const records = rows.map(hydrateRecord);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: ONE_CLICK_WIRING_FEATURE_ID,
      operation: "list",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startedMs),
      statusCode: 200,
      nowMs: params.nowMs,
    });
    return records;
  }

  getById(params: {
    tenantId: string;
    actorId: string;
    id: string;
    nowMs?: number;
  }): OneClickWiringRecord | null {
    const startedMs = Date.now();
    const row = this.repo.findById(params.tenantId, params.id);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: ONE_CLICK_WIRING_FEATURE_ID,
      operation: "get",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startedMs),
      statusCode: row ? 200 : 404,
      nowMs: params.nowMs,
    });
    return row ? hydrateRecord(row) : null;
  }

  findOwnerTenantById(id: string): string | null {
    return this.repo.findOwnerTenantById(id);
  }

  update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    patch: unknown;
    nowMs?: number;
  }): OneClickWiringUpdateResult | null {
    const startedMs = Date.now();
    const parsed = OneClickWiringPatchSchema.parse(params.patch);
    const currentRow = this.repo.findById(params.tenantId, params.id);
    if (!currentRow) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: ONE_CLICK_WIRING_FEATURE_ID,
        operation: "update",
        units: 1,
        latencyMs: Math.max(0, Date.now() - startedMs),
        statusCode: 404,
        nowMs: params.nowMs,
      });
      return null;
    }

    const currentPlan = JSON.parse(
      currentRow.payloadJson,
    ) as OneClickWiringPlan;
    const nextEnableRls = parsed.enableRls ?? currentPlan.enableRls;
    const nextTablesInput = parsed.tables ?? currentPlan.tables;
    const nextRlsPolicies = buildDeterministicRlsPolicies(
      nextTablesInput,
      nextEnableRls,
    );
    const nextTables = nextRlsPolicies.map((p) => p.table);
    const nextStatus =
      parsed.status ?? (currentRow.status as OneClickWiringStatus);
    const nextDegraded = nextStatus === "degraded_fallback";

    const nextPlanChecksum = sha256Checksum({
      tenantId: params.tenantId,
      projectName: currentPlan.projectName,
      provider: currentPlan.provider,
      authStrategy: currentPlan.authStrategy,
      enableRls: nextEnableRls,
      tables: nextTables,
      rlsPolicies: nextRlsPolicies,
      authScaffold: currentPlan.authScaffold,
      connectionFingerprint: currentPlan.connectionFingerprint,
      confidenceScore: currentPlan.confidenceScore,
      degraded: nextDegraded,
    });

    const nextPlan: OneClickWiringPlan = {
      ...currentPlan,
      enableRls: nextEnableRls,
      tables: nextTables,
      rlsPolicies: nextRlsPolicies,
      planChecksum: nextPlanChecksum,
      degraded: nextDegraded,
      ...(nextDegraded ? { fallbackCode: "SES-2" as const } : {}),
    };
    if (!nextDegraded && "fallbackCode" in nextPlan) {
      delete nextPlan.fallbackCode;
    }

    const updatedRow = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: parsed.expectedVersion,
      status: nextStatus,
      payload: nextPlan,
      nowMs: params.nowMs,
    });

    if (!updatedRow) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: ONE_CLICK_WIRING_FEATURE_ID,
        operation: "update",
        units: 1,
        latencyMs: Math.max(0, Date.now() - startedMs),
        statusCode: 404,
        nowMs: params.nowMs,
      });
      return null;
    }

    const record = hydrateRecord(updatedRow);
    const cloudEvent = buildCloudEvent({
      type: ONE_CLICK_WIRING_CLOUD_EVENT_TYPE,
      source: CLOUD_EVENT_SOURCE,
      subject: record.id,
      nowMs: params.nowMs,
      data: {
        featureId: ONE_CLICK_WIRING_FEATURE_ID,
        tenantId: params.tenantId,
        actorId: params.actorId,
        recordId: record.id,
        status: record.status,
        version: record.version,
        planChecksum: record.plan.planChecksum,
      },
    });

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: ONE_CLICK_WIRING_FEATURE_ID,
      operation: "update",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startedMs),
      statusCode: 200,
      nowMs: params.nowMs,
    });

    return { record, cloudEvent };
  }

  softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
    nowMs?: number;
  }): OneClickWiringDeleteResult {
    const startedMs = Date.now();
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
      nowMs: params.nowMs,
    });

    const cloudEvent = deleted
      ? buildCloudEvent({
          type: ONE_CLICK_WIRING_CLOUD_EVENT_TYPE,
          source: CLOUD_EVENT_SOURCE,
          subject: params.id,
          nowMs: params.nowMs,
          data: {
            featureId: ONE_CLICK_WIRING_FEATURE_ID,
            tenantId: params.tenantId,
            actorId: params.actorId,
            recordId: params.id,
            deleted: true as const,
          },
        })
      : null;

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: ONE_CLICK_WIRING_FEATURE_ID,
      operation: "soft_delete",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startedMs),
      statusCode: deleted ? 200 : 404,
      nowMs: params.nowMs,
    });

    return { deleted, cloudEvent };
  }

  streamSse(params: {
    tenantId: string;
    actorId: string;
    id: string;
    nowMs?: number;
  }): string | null {
    const startedMs = Date.now();
    const row = this.repo.findById(params.tenantId, params.id);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: ONE_CLICK_WIRING_FEATURE_ID,
      operation: "stream_sse",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startedMs),
      statusCode: row ? 200 : 404,
      nowMs: params.nowMs,
    });
    if (!row) {
      return null;
    }

    const record = hydrateRecord(row);
    const cloudEvent = buildCloudEvent({
      type: ONE_CLICK_WIRING_CLOUD_EVENT_TYPE,
      source: CLOUD_EVENT_SOURCE,
      subject: record.id,
      nowMs: params.nowMs,
      data: {
        featureId: ONE_CLICK_WIRING_FEATURE_ID,
        tenantId: record.tenantId,
        recordId: record.id,
        status: record.status,
        version: record.version,
        planChecksum: record.plan.planChecksum,
        degraded: record.plan.degraded,
      },
    });

    return formatSseStream([
      {
        id: `${record.id}:1`,
        event: "wiring.plan",
        data: {
          recordId: record.id,
          projectName: record.plan.projectName,
          provider: record.plan.provider,
          authStrategy: record.plan.authStrategy,
          confidenceScore: record.plan.confidenceScore,
          status: record.status,
          degraded: record.plan.degraded,
        },
      },
      {
        id: `${record.id}:2`,
        event: "wiring.rls_policies",
        data: {
          enableRls: record.plan.enableRls,
          policies: record.plan.rlsPolicies,
        },
      },
      {
        id: `${record.id}:3`,
        event: "wiring.auth_scaffold",
        data: record.plan.authScaffold,
      },
      {
        id: `${record.id}:4`,
        event: "wiring.complete",
        data: cloudEvent,
      },
    ]);
  }
}
