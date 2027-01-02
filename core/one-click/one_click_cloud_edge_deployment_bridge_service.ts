import {
  type DrizzleDurableQueueRepository,
  type DrizzleFeatureStateRepository,
  type DrizzleUsageLedgerRepository,
  type DurableQueueRow,
  type FeatureStateRow,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  hmacSha256Hex,
  sha256Checksum,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  buildDeterministicRetrySchedule,
  type CloudEdgeDeployAdapter,
  CloudEdgeDeployBridgeError,
  computeExponentialJitterBackoffMs,
  DefaultCloudEdgeDeployAdapter,
  MIN_WEBHOOK_SIGNING_SECRET_LENGTH,
  type RetryBackoffStep,
  type SignedWebhookDispatch,
  verifyWebhookSignature,
} from "./one_click_cloud_edge_deployment_bridge_adapter";
import {
  buildTargetKey,
  type CloudEdgeDeployCreateInput,
  CloudEdgeDeployCreateSchema,
  type CloudEdgeDeployPatchInput,
  CloudEdgeDeployPatchSchema,
  type CloudEdgeDeployProvider,
  ProcessQueueBatchInputSchema,
} from "./one_click_cloud_edge_deployment_bridge_schema";

export { verifyWebhookSignature };

export const F07_FEATURE_ID = "R36-F07" as const;
export const F07_EVENT_TYPE =
  "com.atelier.r36.one_click_cloud_edge_deployment_bridge.v1" as const;
const F07_EVENT_SOURCE = "/core/one-click/deployment-bridge" as const;

export interface CloudEdgeDeploymentPayload {
  projectId: string;
  targetProvider: CloudEdgeDeployProvider;
  region: string;
  artifactDigest: string;
  maxRetries: number;
  webhookUrl: string | null;
  deploymentUrl: string | null;
  deploymentDigest: string;
  retrySchedule: RetryBackoffStep[];
  webhookDispatch: SignedWebhookDispatch | null;
  degraded: boolean;
  fallbackTag: "[SES-2]" | null;
  fallbackReason: string | null;
  createdBy: string;
  updatedBy: string;
  eventSignature?: string;
}

export interface ProcessQueueBatchResult {
  processed: number;
  acked: number;
  retried: number;
  deadLettered: number;
  items: DurableQueueRow[];
}

export interface OneClickCloudEdgeDeploymentBridgeServiceOptions {
  webhookSigningSecret?: string;
  adapter?: CloudEdgeDeployAdapter;
  breaker?: TenantCircuitBreaker;
  requireReceipt?: boolean;
  durableQueue?: DrizzleDurableQueueRepository;
  retryBaseMs?: number;
}

export class OneClickCloudEdgeDeploymentBridgeService {
  private readonly adapter: CloudEdgeDeployAdapter;
  private readonly breaker: TenantCircuitBreaker;
  private readonly requireReceipt: boolean;
  private readonly durableQueue?: DrizzleDurableQueueRepository;
  private readonly retryBaseMs: number;
  private readonly configuredWebhookSigningSecret?: string;

  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    options?: OneClickCloudEdgeDeploymentBridgeServiceOptions,
  ) {
    this.configuredWebhookSigningSecret = options?.webhookSigningSecret;
    this.adapter = options?.adapter ?? new DefaultCloudEdgeDeployAdapter();
    this.breaker = options?.breaker ?? new TenantCircuitBreaker();
    this.requireReceipt = options?.requireReceipt === true;
    this.durableQueue = options?.durableQueue;
    this.retryBaseMs = options?.retryBaseMs ?? 250;
  }

  private resolveWebhookSigningSecret(): string | undefined {
    return (
      this.configuredWebhookSigningSecret ??
      process.env.WEBSITE_BUILDER_AUTH_SECRET
    );
  }

  private buildBreakerKey(tenantId: string, targetKey: string): string {
    return `${tenantId}:${targetKey}`;
  }

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: CloudEdgeDeployCreateInput;
  }): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
    degraded: boolean;
    latencyMs: number;
  } {
    const startedAt = Date.now();
    const parsed = CloudEdgeDeployCreateSchema.parse(params.input);
    const targetKey = buildTargetKey(parsed.targetProvider, parsed.region);
    const breakerKey = this.buildBreakerKey(params.tenantId, targetKey);

    let webhookSigningSecret: string | undefined;
    if (parsed.webhookUrl) {
      webhookSigningSecret = this.resolveWebhookSigningSecret();
      if (
        !webhookSigningSecret ||
        webhookSigningSecret.length < MIN_WEBHOOK_SIGNING_SECRET_LENGTH
      ) {
        const latencyMs = Math.max(0, Date.now() - startedAt);
        this.usageLedger.record({
          tenantId: params.tenantId,
          actorId: params.actorId,
          featureId: F07_FEATURE_ID,
          operation: "create:secret_rejected",
          units: 1,
          latencyMs,
          statusCode: 500,
        });
        throw new CloudEdgeDeployBridgeError(
          "WEBHOOK_SIGNING_SECRET_INVALID",
          `A webhook signing secret of at least ${MIN_WEBHOOK_SIGNING_SECRET_LENGTH} characters is required when webhookUrl is provided.`,
        );
      }
    }

    const existing = this.repo.findByIdempotencyKey(
      params.tenantId,
      params.idempotencyKey,
    );
    if (existing) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const existingDegraded = existing.status === "degraded_fallback";
      const event = buildCloudEvent({
        type: F07_EVENT_TYPE,
        source: F07_EVENT_SOURCE,
        subject: existing.id,
        data: {
          tenantId: params.tenantId,
          deploymentId: existing.id,
          status: existing.status,
          deduplicated: true,
          degraded: existingDegraded,
          auditChecksum: existing.auditChecksum,
        },
      });
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F07_FEATURE_ID,
        operation: "create:deduplicated",
        units: 1,
        latencyMs,
        statusCode: 200,
      });
      return {
        row: existing,
        deduplicated: true,
        event,
        degraded: existingDegraded,
        latencyMs,
      };
    }

    let degraded = false;
    let status: "deployed" | "degraded_fallback" = "deployed";
    let payload: CloudEdgeDeploymentPayload;

    const buildFallbackPayload = (
      reason: string,
    ): CloudEdgeDeploymentPayload => {
      const fallbackDigest = sha256Checksum({
        tenantId: params.tenantId,
        projectId: parsed.projectId,
        targetProvider: parsed.targetProvider,
        region: parsed.region,
        artifactDigest: parsed.artifactDigest,
        idempotencyKey: params.idempotencyKey,
        fallbackTag: "[SES-2]",
      });
      return {
        projectId: parsed.projectId,
        targetProvider: parsed.targetProvider,
        region: parsed.region,
        artifactDigest: parsed.artifactDigest,
        maxRetries: parsed.maxRetries,
        webhookUrl: parsed.webhookUrl ?? null,
        deploymentUrl: null,
        deploymentDigest: fallbackDigest,
        retrySchedule: buildDeterministicRetrySchedule({
          seed: fallbackDigest,
          maxRetries: parsed.maxRetries,
          baseMs: this.retryBaseMs,
        }),
        webhookDispatch: null,
        degraded: true,
        fallbackTag: "[SES-2]",
        fallbackReason: reason,
        createdBy: params.actorId,
        updatedBy: params.actorId,
        eventSignature: webhookSigningSecret
          ? hmacSha256Hex(fallbackDigest, webhookSigningSecret)
          : undefined,
      };
    };

    if (this.breaker.isOpen(breakerKey)) {
      degraded = true;
      status = "degraded_fallback";
      payload = buildFallbackPayload(
        `[SES-2] Circuit breaker open for target ${targetKey}; queued deterministic fallback.`,
      );
    } else {
      try {
        const result = this.adapter.deploy({
          tenantId: params.tenantId,
          actorId: params.actorId,
          idempotencyKey: params.idempotencyKey,
          input: parsed,
          webhookSigningSecret,
        });
        this.breaker.recordSuccess(breakerKey);
        payload = {
          projectId: parsed.projectId,
          targetProvider: parsed.targetProvider,
          region: parsed.region,
          artifactDigest: parsed.artifactDigest,
          maxRetries: parsed.maxRetries,
          webhookUrl: parsed.webhookUrl ?? null,
          deploymentUrl: result.deploymentUrl,
          deploymentDigest: result.deploymentDigest,
          retrySchedule: result.retrySchedule,
          webhookDispatch: result.webhookDispatch,
          degraded: false,
          fallbackTag: null,
          fallbackReason: null,
          createdBy: params.actorId,
          updatedBy: params.actorId,
        };
      } catch (err) {
        this.breaker.recordFailure(breakerKey);
        degraded = true;
        status = "degraded_fallback";
        const reason =
          err instanceof Error
            ? err.message
            : "Unknown deployment bridge error";
        payload = buildFallbackPayload(`[SES-2] ${reason}`);
      }
    }

    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status: this.requireReceipt && status === "deployed" ? "queued" : status,
      payload,
    });

    if (this.durableQueue && !deduplicated) {
      this.durableQueue.enqueue({
        tenantId: params.tenantId,
        deploymentId: row.id,
        targetKey,
        payload: {
          deploymentId: row.id,
          projectId: payload.projectId,
          targetProvider: payload.targetProvider,
          region: payload.region,
          artifactDigest: payload.artifactDigest,
          deploymentDigest: payload.deploymentDigest,
          deploymentUrl: payload.deploymentUrl,
          webhookUrl: payload.webhookUrl,
          idempotencyKey: params.idempotencyKey,
        },
        maxRetries: parsed.maxRetries,
        nowMs: startedAt,
      });
    }

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const event = buildCloudEvent({
      type: F07_EVENT_TYPE,
      source: F07_EVENT_SOURCE,
      subject: row.id,
      data: {
        tenantId: params.tenantId,
        deploymentId: row.id,
        projectId: payload.projectId,
        targetProvider: payload.targetProvider,
        region: payload.region,
        status: row.status,
        deploymentUrl: payload.deploymentUrl,
        deploymentDigest: payload.deploymentDigest,
        degraded,
        deduplicated,
        auditChecksum: row.auditChecksum,
      },
    });

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F07_FEATURE_ID,
      operation: degraded ? "create:degraded_fallback" : "create",
      units: 1,
      latencyMs,
      statusCode: degraded ? 202 : 201,
    });

    return {
      row,
      deduplicated,
      event,
      degraded,
      latencyMs,
    };
  }

  processQueueBatch(params: {
    tenantId: string;
    actorId: string;
    limit?: number;
    nowMs?: number;
    failTargets?: string[];
  }): ProcessQueueBatchResult {
    const startedAt = Date.now();
    const parsed = ProcessQueueBatchInputSchema.parse(params);
    const effectiveNowMs = parsed.nowMs ?? startedAt;

    if (!this.durableQueue) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      this.usageLedger.record({
        tenantId: parsed.tenantId,
        actorId: parsed.actorId,
        featureId: F07_FEATURE_ID,
        operation: "queue:process_batch",
        units: 1,
        latencyMs,
        statusCode: 200,
        nowMs: effectiveNowMs,
      });
      return {
        processed: 0,
        acked: 0,
        retried: 0,
        deadLettered: 0,
        items: [],
      };
    }

    const failTargetSet = new Set(parsed.failTargets ?? []);
    const claimedJobs = this.durableQueue.claimReady(
      parsed.tenantId,
      parsed.limit,
      effectiveNowMs,
    );

    let acked = 0;
    let retried = 0;
    let deadLettered = 0;
    const items: DurableQueueRow[] = [];

    for (const job of claimedJobs) {
      const breakerKey = this.buildBreakerKey(parsed.tenantId, job.targetKey);

      if (this.breaker.isOpen(breakerKey)) {
        const backoffMs = computeExponentialJitterBackoffMs({
          seed: job.id,
          attempt: job.attempts,
          baseMs: this.retryBaseMs,
        });
        const updated = this.durableQueue.nackWithBackoff({
          tenantId: parsed.tenantId,
          id: job.id,
          errorMessage: `[SES-2] Circuit breaker open for target ${job.targetKey}`,
          backoffMs,
          nowMs: effectiveNowMs,
        });
        if (updated) {
          items.push(updated);
          if (updated.status === "dead_letter") {
            deadLettered += 1;
          } else {
            retried += 1;
          }
        }
        continue;
      }

      if (failTargetSet.has(job.targetKey)) {
        this.breaker.recordFailure(breakerKey);
        const backoffMs = computeExponentialJitterBackoffMs({
          seed: job.id,
          attempt: job.attempts,
          baseMs: this.retryBaseMs,
        });
        const updated = this.durableQueue.nackWithBackoff({
          tenantId: parsed.tenantId,
          id: job.id,
          errorMessage: `Downstream target ${job.targetKey} failed on attempt ${job.attempts}`,
          backoffMs,
          nowMs: effectiveNowMs,
        });
        if (updated) {
          items.push(updated);
          if (updated.status === "dead_letter") {
            deadLettered += 1;
          } else {
            retried += 1;
          }
        }
        continue;
      }

      this.breaker.recordSuccess(breakerKey);
      const ackedRow = this.durableQueue.ack(
        parsed.tenantId,
        job.id,
        effectiveNowMs,
      );
      if (ackedRow) {
        items.push(ackedRow);
        acked += 1;
      }
    }

    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId: parsed.tenantId,
      actorId: parsed.actorId,
      featureId: F07_FEATURE_ID,
      operation: "queue:process_batch",
      units: Math.max(1, items.length),
      latencyMs,
      statusCode: deadLettered > 0 ? 207 : 200,
      nowMs: effectiveNowMs,
    });

    return {
      processed: items.length,
      acked,
      retried,
      deadLettered,
      items,
    };
  }

  listQueueJobs(tenantId: string): DurableQueueRow[] {
    const startedAt = Date.now();
    const rows = this.durableQueue
      ? this.durableQueue.listByTenant(tenantId)
      : [];
    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: F07_FEATURE_ID,
      operation: "queue:list",
      units: 1,
      latencyMs,
      statusCode: 200,
    });
    return rows;
  }

  list(tenantId: string): FeatureStateRow[] {
    const startedAt = Date.now();
    const rows = this.repo.listByTenant(tenantId);
    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: F07_FEATURE_ID,
      operation: "list",
      units: 1,
      latencyMs,
      statusCode: 200,
    });
    return rows;
  }

  getById(tenantId: string, id: string): FeatureStateRow | null {
    const startedAt = Date.now();
    const row = this.repo.findById(tenantId, id);
    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: F07_FEATURE_ID,
      operation: "getById",
      units: 1,
      latencyMs,
      statusCode: row ? 200 : 404,
    });
    return row;
  }

  findOwnerTenantById(id: string): string | null {
    const startedAt = Date.now();
    const ownerTenantId = this.repo.findOwnerTenantById(id);
    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId: ownerTenantId ?? "unknown",
      actorId: "system",
      featureId: F07_FEATURE_ID,
      operation: "findOwnerTenantById",
      units: 1,
      latencyMs,
      statusCode: ownerTenantId ? 200 : 404,
    });
    return ownerTenantId;
  }

  update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: CloudEdgeDeployPatchInput;
  }): FeatureStateRow | null {
    const startedAt = Date.now();
    const parsed = CloudEdgeDeployPatchSchema.parse(params.input);
    const current = this.repo.findById(params.tenantId, params.id);
    if (!current) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F07_FEATURE_ID,
        operation: "update",
        units: 1,
        latencyMs,
        statusCode: 404,
      });
      return null;
    }

    const currentPayload = JSON.parse(
      current.payloadJson,
    ) as Partial<CloudEdgeDeploymentPayload>;
    const nextPayload: Partial<CloudEdgeDeploymentPayload> = {
      ...currentPayload,
      region: parsed.region ?? currentPayload.region,
      degraded:
        parsed.status !== undefined
          ? parsed.status === "degraded_fallback"
          : currentPayload.degraded,
      updatedBy: params.actorId,
    };

    try {
      const updated = this.repo.updateWithOptimisticLock({
        tenantId: params.tenantId,
        id: params.id,
        expectedVersion: parsed.expectedVersion,
        status: parsed.status,
        payload: nextPayload,
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F07_FEATURE_ID,
        operation: "update",
        units: 1,
        latencyMs,
        statusCode: updated ? 200 : 404,
      });
      return updated;
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F07_FEATURE_ID,
        operation: "update:conflict",
        units: 1,
        latencyMs,
        statusCode: 409,
      });
      throw err;
    }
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
    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F07_FEATURE_ID,
      operation: "softDelete",
      units: 1,
      latencyMs,
      statusCode: deleted ? 200 : 404,
    });
    return deleted;
  }

  streamSse(tenantId: string, id: string): string | null {
    const startedAt = Date.now();
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      this.usageLedger.record({
        tenantId,
        actorId: "system",
        featureId: F07_FEATURE_ID,
        operation: "streamSse",
        units: 1,
        latencyMs,
        statusCode: 404,
      });
      return null;
    }

    const parsedPayload = JSON.parse(row.payloadJson) as Record<
      string,
      unknown
    >;
    const sseBody = formatSseStream([
      {
        id: `${row.id}:v${row.version}`,
        event: "deployment.snapshot",
        data: {
          id: row.id,
          tenantId: row.tenantId,
          status: row.status,
          version: row.version,
          auditChecksum: row.auditChecksum,
          payload: parsedPayload,
        },
      },
      {
        id: `${row.id}:complete`,
        event: F07_EVENT_TYPE,
        data: {
          id: row.id,
          status: row.status,
          degraded: row.status === "degraded_fallback",
          updatedAt: row.updatedAt,
        },
      },
    ]);

    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: F07_FEATURE_ID,
      operation: "streamSse",
      units: 1,
      latencyMs,
      statusCode: 200,
    });
    return sseBody;
  }
}
