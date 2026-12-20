import crypto from "node:crypto";
import { websiteBuilderCommsDeliveryLogF26 } from "../../src/db/prod_schema";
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
  generateDkimRsaKeyPair,
  signDkimEmail,
  verifyDkimEmailSignature,
  verifyInboundReplySignature,
  type DkimKeyPair,
  type SignedDkimMessage,
} from "./r25_branded_email_edge_inbound_reply_pipe_adapter";
import {
  BrandedEmailCreateSchema,
  BrandedEmailPatchSchema,
  EnqueueOutboundEmailSchema,
  F26_CLOUD_EVENT_TYPE,
  F26_CONTRACT,
  F26_FEATURE_ID,
  InboundReplyWebhookSchema,
  type BrandedEmailCreateInput,
  type BrandedEmailPatchInput,
  type EnqueueOutboundEmailInput,
  type InboundReplyWebhookInput,
} from "./r25_branded_email_edge_inbound_reply_pipe_schema";

export class InboundReplySignatureError extends Error {
  constructor(message = "Invalid or expired inbound reply HMAC signature.") {
    super(message);
    this.name = "InboundReplySignatureError";
  }
}

export class R25BrandedEmailEdgeService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly usageLedger: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly dkimKeyPair: DkimKeyPair;
  private readonly inboundSecret: string;

  constructor(params: {
    db: ProdDb;
    dkimKeyPair?: DkimKeyPair;
    inboundSecret?: string;
    circuitBreaker?: TenantCircuitBreaker;
  }) {
    this.repo = new DrizzleFeatureStateRepository(
      params.db,
      websiteBuilderCommsDeliveryLogF26,
    );
    this.usageLedger = new DrizzleUsageLedgerRepository(params.db);
    this.circuitBreaker = params.circuitBreaker ?? new TenantCircuitBreaker();
    this.dkimKeyPair = params.dkimKeyPair ?? generateDkimRsaKeyPair();
    this.inboundSecret =
      params.inboundSecret ?? crypto.randomBytes(32).toString("hex");
  }

  getDkimPublicKeyPem(): string {
    return this.dkimKeyPair.publicKeyPem;
  }

  createConfig(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: BrandedEmailCreateInput;
  }): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
  } {
    const started = performance.now();
    if (this.circuitBreaker.isOpen(params.tenantId)) {
      throw new Error("CIRCUIT_BREAKER_OPEN");
    }
    const parsed = BrandedEmailCreateSchema.parse(params.input);
    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status: "active",
      payload: {
        featureId: F26_FEATURE_ID,
        contract: F26_CONTRACT,
        actorId: params.actorId,
        ...parsed,
        dispatchedCount: 0,
        inboundRepliesCount: 0,
      },
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F26_FEATURE_ID,
      operation: "email.config.create",
      units: 1,
      latencyMs,
      statusCode: deduplicated ? 200 : 201,
    });
    this.circuitBreaker.recordSuccess(params.tenantId);
    const event = buildCloudEvent({
      type: F26_CLOUD_EVENT_TYPE,
      source: `/tenants/${params.tenantId}/comms/email`,
      subject: row.id,
      data: {
        action: "email_config.created",
        configId: row.id,
        domain: parsed.domain,
        deduplicated,
      },
    });
    return { row, deduplicated, event };
  }

  getConfig(tenantId: string, id: string): FeatureStateRow | null {
    return this.repo.findById(tenantId, id);
  }

  listConfigs(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.repo.listByTenant(tenantId, limit);
  }

  updateConfig(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: BrandedEmailPatchInput;
  }): { row: FeatureStateRow; event: CloudEventEnvelope } {
    const parsed = BrandedEmailPatchSchema.parse(params.input);
    const existing = this.repo.findById(params.tenantId, params.id);
    if (!existing) {
      throw new Error(`Email config not found: ${params.id}`);
    }
    const current = JSON.parse(existing.payloadJson) as Record<string, unknown>;
    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: {
        ...current,
        mtaStsMode: parsed.mtaStsMode ?? current.mtaStsMode,
        dkimSelector: parsed.dkimSelector ?? current.dkimSelector,
      },
    });
    if (!updated) {
      throw new OptimisticLockError(parsed.expectedVersion, existing.version);
    }
    const event = buildCloudEvent({
      type: F26_CLOUD_EVENT_TYPE,
      source: `/tenants/${params.tenantId}/comms/email`,
      subject: updated.id,
      data: { action: "email_config.updated", version: updated.version },
    });
    return { row: updated, event };
  }

  softDeleteConfig(params: { tenantId: string; actorId: string; id: string }): {
    deleted: boolean;
  } {
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    return { deleted };
  }

  enqueueOutbound(params: {
    tenantId: string;
    actorId: string;
    input: EnqueueOutboundEmailInput;
  }): {
    signed: SignedDkimMessage;
    dkimVerified: boolean;
    latencyMs: number;
    event: CloudEventEnvelope;
  } {
    const started = performance.now();
    const parsed = EnqueueOutboundEmailSchema.parse(params.input);
    const cfgRow = this.repo.findById(params.tenantId, parsed.configId);
    if (!cfgRow) {
      throw new Error(`Email config not found: ${parsed.configId}`);
    }
    const cfg = JSON.parse(cfgRow.payloadJson) as {
      domain: string;
      dkimSelector: string;
      fromAddress: string;
      mtaStsMode: "enforce" | "testing" | "none";
      mtaStsMaxAgeSeconds: number;
      dispatchedCount?: number;
    };

    const signed = signDkimEmail({
      privateKeyPem: this.dkimKeyPair.privateKeyPem,
      domain: cfg.domain,
      selector: cfg.dkimSelector,
      fromAddress: cfg.fromAddress,
      toAddress: parsed.toAddress,
      subject: parsed.subject,
      textBody: parsed.textBody,
      mtaStsMode: cfg.mtaStsMode,
      mtaStsMaxAgeSeconds: cfg.mtaStsMaxAgeSeconds,
    });
    const dkimVerified = verifyDkimEmailSignature({
      publicKeyPem: this.dkimKeyPair.publicKeyPem,
      fromAddress: cfg.fromAddress,
      toAddress: parsed.toAddress,
      subject: parsed.subject,
      textBody: parsed.textBody,
      dkimSignatureHeader: signed.dkimSignatureHeader,
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F26_FEATURE_ID,
      operation: "email.outbound.enqueue",
      units: 1,
      latencyMs,
      statusCode: 202,
    });
    const event = buildCloudEvent({
      type: F26_CLOUD_EVENT_TYPE,
      source: `/tenants/${params.tenantId}/comms/email`,
      subject: signed.messageId,
      data: {
        action: "email.enqueued",
        messageId: signed.messageId,
        toAddress: parsed.toAddress,
        envelopeSha256: signed.envelopeSha256,
      },
    });
    return { signed, dkimVerified, latencyMs, event };
  }

  ingestInboundReply(params: {
    tenantId: string;
    actorId: string;
    input: InboundReplyWebhookInput;
    nowSec?: number;
  }): {
    accepted: boolean;
    threadId: string;
    event: CloudEventEnvelope;
  } {
    const parsed = InboundReplyWebhookSchema.parse(params.input);
    const valid = verifyInboundReplySignature({
      messageId: parsed.messageId,
      fromAddress: parsed.fromAddress,
      toAddress: parsed.toAddress,
      inReplyToThreadId: parsed.inReplyToThreadId,
      timestampSec: parsed.timestampSec,
      signatureHex: parsed.signatureHex,
      secret: this.inboundSecret,
      nowSec: params.nowSec,
    });
    if (!valid) {
      throw new InboundReplySignatureError();
    }
    const event = buildCloudEvent({
      type: F26_CLOUD_EVENT_TYPE,
      source: `/tenants/${params.tenantId}/comms/email/inbound`,
      subject: parsed.inReplyToThreadId,
      data: {
        action: "email.inbound_reply",
        messageId: parsed.messageId,
        fromAddress: parsed.fromAddress,
        threadId: parsed.inReplyToThreadId,
      },
    });
    return { accepted: true, threadId: parsed.inReplyToThreadId, event };
  }

  streamSse(tenantId: string, id: string): string {
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      return formatSseStream([
        {
          id: `${id}-missing`,
          event: "email.not_found",
          data: { tenantId, id, featureId: F26_FEATURE_ID },
        },
      ]);
    }
    return formatSseStream([
      {
        id: `${row.id}-v${row.version}`,
        event: "email.config.state",
        data: {
          id: row.id,
          tenantId: row.tenantId,
          status: row.status,
          version: row.version,
        },
      },
    ]);
  }
}
