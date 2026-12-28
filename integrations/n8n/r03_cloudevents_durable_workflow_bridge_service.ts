import { performance } from "node:perf_hooks";
import type {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  DrizzleWorkflowOutboxRepository,
  FeatureStateRow,
  WorkflowOutboxRow,
} from "../../src/server/prod/db_repositories";
import {
  formatSseStream,
  sha256Checksum,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  buildSignedWorkflowBridgeEvent,
  computeRetryBackoffMs,
} from "./r03_cloudevents_durable_workflow_bridge_adapter";
import {
  type PollOutboxInput,
  PollOutboxInputSchema,
  R36_F13_CLOUDEVENT_TYPE,
  R36_F13_FEATURE_ID,
  type WorkflowBridgeCreateInput,
  WorkflowBridgeCreateSchema,
  type WorkflowBridgePatchInput,
  WorkflowBridgePatchSchema,
  type WorkflowBridgeStatus,
} from "./r03_cloudevents_durable_workflow_bridge_schema";

export interface WorkflowBridgeServiceOptions {
  signingSecret?: string;
  workflowOutbox?: DrizzleWorkflowOutboxRepository;
  breaker?: TenantCircuitBreaker;
}

interface StoredWorkflowBridgePayload {
  workflowId: string;
  targetUrl: string;
  eventType: string;
  subject: string;
  eventId: string;
  dataHash: string;
  signatureHex: string;
  envelopeJson: string;
  maxRetries: number;
  degradedFallback: boolean;
  outboxId: string | null;
}

export interface WorkflowBridgeRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  status: WorkflowBridgeStatus;
  workflowId: string;
  targetUrl: string;
  eventType: string;
  subject: string;
  eventId: string;
  dataHash: string;
  signatureHex: string;
  envelopeJson: string;
  maxRetries: number;
  degradedFallback: boolean;
  outboxId: string | null;
  auditChecksum: string;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface DispatchReceipt {
  outboxId: string;
  workflowId: string;
  targetUrl: string;
  eventId: string;
  receiptHash: string;
  attempts: number;
  deliveredAt: number;
}

export interface PollOutboxResult {
  polled: number;
  delivered: number;
  retried: number;
  deadLettered: number;
  circuitOpenSkipped: number;
  receipts: DispatchReceipt[];
}

function mapStateRow(row: FeatureStateRow): WorkflowBridgeRecord {
  const payload = JSON.parse(row.payloadJson) as StoredWorkflowBridgePayload;
  return {
    id: row.id,
    tenantId: row.tenantId,
    idempotencyKey: row.idempotencyKey,
    status: row.status as WorkflowBridgeStatus,
    workflowId: payload.workflowId,
    targetUrl: payload.targetUrl,
    eventType: payload.eventType,
    subject: payload.subject,
    eventId: payload.eventId,
    dataHash: payload.dataHash,
    signatureHex: payload.signatureHex,
    envelopeJson: payload.envelopeJson,
    maxRetries: payload.maxRetries,
    degradedFallback: payload.degradedFallback,
    outboxId: payload.outboxId,
    auditChecksum: row.auditChecksum,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class R03CloudEventsDurableWorkflowBridgeService {
  private readonly signingSecret: string;
  private readonly workflowOutbox?: DrizzleWorkflowOutboxRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    options: WorkflowBridgeServiceOptions = {},
  ) {
    if (!options.signingSecret)
      throw new Error("Missing webhook signing secret");
    this.signingSecret = options.signingSecret;
    this.workflowOutbox = options.workflowOutbox;
    this.breaker =
      options.breaker ?? new TenantCircuitBreaker(5, 30_000, 15_000);
  }

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: WorkflowBridgeCreateInput;
    nowMs?: number;
  }): {
    record: WorkflowBridgeRecord;
    deduplicated: boolean;
    outboxRow: WorkflowOutboxRow | null;
    degradedFallback: boolean;
  } {
    const start = performance.now();
    const parsed = WorkflowBridgeCreateSchema.parse(params.input);
    const nowMs = params.nowMs ?? Date.now();
    const built = buildSignedWorkflowBridgeEvent({
      tenantId: params.tenantId,
      actorId: params.actorId,
      input: parsed,
      signingSecret: this.signingSecret,
      nowMs,
    });
    const status: WorkflowBridgeStatus = parsed.simulateDegraded
      ? "degraded_fallback"
      : "queued";

    const storedPayload: StoredWorkflowBridgePayload = {
      workflowId: parsed.workflowId,
      targetUrl: parsed.targetUrl,
      eventType: parsed.eventType,
      subject: built.envelope.subject,
      eventId: built.envelope.id,
      dataHash: built.dataHash,
      signatureHex: built.signatureHex,
      envelopeJson: built.rawBody,
      maxRetries: parsed.maxRetries,
      degradedFallback: Boolean(parsed.simulateDegraded),
      outboxId: null,
    };

    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload: storedPayload,
      nowMs,
    });

    let outboxRow: WorkflowOutboxRow | null = null;
    if (!deduplicated && this.workflowOutbox) {
      outboxRow = this.workflowOutbox.enqueue({
        tenantId: params.tenantId,
        workflowId: parsed.workflowId,
        targetUrl: parsed.targetUrl,
        eventId: built.envelope.id,
        eventType: R36_F13_CLOUDEVENT_TYPE,
        envelopeJson: built.rawBody,
        signatureHex: built.signatureHex,
        maxRetries: parsed.maxRetries,
        nowMs,
      });
    }

    const record = mapStateRow(row);
    if (outboxRow) {
      record.outboxId = outboxRow.id;
    }

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R36_F13_FEATURE_ID,
      operation: deduplicated ? "create_deduplicated" : "create",
      units: 1,
      latencyMs: Math.max(0, Math.round(performance.now() - start)),
      statusCode: deduplicated ? 200 : 201,
      nowMs,
    });

    return {
      record,
      deduplicated,
      outboxRow,
      degradedFallback: Boolean(parsed.simulateDegraded),
    };
  }

  pollAndDispatchOutbox(
    params: {
      tenantId: string;
      actorId: string;
    } & PollOutboxInput,
  ): PollOutboxResult {
    const start = performance.now();
    const parsed = PollOutboxInputSchema.parse({
      limit: params.limit,
      nowMs: params.nowMs,
      failTargetUrls: params.failTargetUrls,
    });
    const nowMs = parsed.nowMs ?? Date.now();
    const limit = parsed.limit ?? 25;

    if (!this.workflowOutbox) {
      return {
        polled: 0,
        delivered: 0,
        retried: 0,
        deadLettered: 0,
        circuitOpenSkipped: 0,
        receipts: [],
      };
    }

    const failTargets = new Set(parsed.failTargetUrls ?? []);
    const pending = this.workflowOutbox.claimPending(
      params.tenantId,
      limit,
      nowMs,
    );

    let delivered = 0;
    let retried = 0;
    let deadLettered = 0;
    let circuitOpenSkipped = 0;
    const receipts: DispatchReceipt[] = [];

    for (const entry of pending) {
      const breakerKey = `${params.tenantId}:${entry.targetUrl}`;
      if (this.breaker.isOpen(breakerKey)) {
        circuitOpenSkipped += 1;
        continue;
      }

      if (failTargets.has(entry.targetUrl)) {
        this.breaker.recordFailure(breakerKey);
        const backoffMs = computeRetryBackoffMs({
          attempt: entry.attempts + 1,
          seedKey: `${entry.id}:${entry.targetUrl}`,
        });
        const updated = this.workflowOutbox.nackOrDeadLetter({
          tenantId: params.tenantId,
          id: entry.id,
          errorMessage: `Delivery failed for target ${entry.targetUrl}`,
          backoffMs,
          nowMs,
        });
        if (updated?.status === "dead_letter") {
          deadLettered += 1;
        } else {
          retried += 1;
        }
        continue;
      }

      const deliveredRow = this.workflowOutbox.markDelivered(
        params.tenantId,
        entry.id,
        nowMs,
      );
      this.breaker.recordSuccess(breakerKey);
      delivered += 1;
      receipts.push({
        outboxId: entry.id,
        workflowId: entry.workflowId,
        targetUrl: entry.targetUrl,
        eventId: entry.eventId,
        receiptHash:
          deliveredRow?.receiptHash ??
          sha256Checksum({
            id: entry.id,
            tenantId: params.tenantId,
            eventId: entry.eventId,
            deliveredAt: nowMs,
          }),
        attempts: deliveredRow?.attempts ?? entry.attempts + 1,
        deliveredAt: nowMs,
      });
    }

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R36_F13_FEATURE_ID,
      operation: "poll_dispatch_outbox",
      units: pending.length,
      latencyMs: Math.max(0, Math.round(performance.now() - start)),
      statusCode: 200,
      nowMs,
    });

    return {
      polled: pending.length,
      delivered,
      retried,
      deadLettered,
      circuitOpenSkipped,
      receipts,
    };
  }

  listOutbox(tenantId: string): WorkflowOutboxRow[] {
    if (!this.workflowOutbox) return [];
    return this.workflowOutbox.listByTenant(tenantId);
  }

  list(tenantId: string, limit = 50): WorkflowBridgeRecord[] {
    return this.repo.listByTenant(tenantId, limit).map(mapStateRow);
  }

  getById(tenantId: string, id: string): WorkflowBridgeRecord | null {
    const row = this.repo.findById(tenantId, id);
    return row ? mapStateRow(row) : null;
  }

  findOwnerTenantById(id: string): string | null {
    return this.repo.findOwnerTenantById(id);
  }

  update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    patch: WorkflowBridgePatchInput;
    nowMs?: number;
  }): WorkflowBridgeRecord | null {
    const start = performance.now();
    const parsed = WorkflowBridgePatchSchema.parse(params.patch);
    const existing = this.repo.findById(params.tenantId, params.id);
    if (!existing) return null;

    const currentPayload = JSON.parse(
      existing.payloadJson,
    ) as StoredWorkflowBridgePayload;
    const nextPayload: StoredWorkflowBridgePayload = {
      ...currentPayload,
      targetUrl: parsed.targetUrl ?? currentPayload.targetUrl,
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status,
      payload: nextPayload,
      nowMs: params.nowMs,
    });

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R36_F13_FEATURE_ID,
      operation: "update",
      units: 1,
      latencyMs: Math.max(0, Math.round(performance.now() - start)),
      statusCode: updated ? 200 : 404,
      nowMs: params.nowMs,
    });

    return updated ? mapStateRow(updated) : null;
  }

  softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
    nowMs?: number;
  }): boolean {
    const start = performance.now();
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
      nowMs: params.nowMs,
    });

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R36_F13_FEATURE_ID,
      operation: "soft_delete",
      units: 1,
      latencyMs: Math.max(0, Math.round(performance.now() - start)),
      statusCode: deleted ? 200 : 404,
      nowMs: params.nowMs,
    });

    return deleted;
  }

  streamSse(tenantId: string, limit = 50): string {
    const records = this.list(tenantId, limit);
    return formatSseStream(
      records.map((record) => ({
        id: record.eventId,
        event: R36_F13_CLOUDEVENT_TYPE,
        data: record,
      })),
    );
  }
}
