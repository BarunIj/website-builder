import {
  DrizzleBillingUsageMeterRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type BillingUsageMeterRow,
  type FeatureStateRow,
  OptimisticLockError,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  aggregateWindowedUsage,
  F20_CONTRACT,
  hashPayloadSha256,
  verifyStripeWebhookSignature,
  type WindowedUsageSummary,
} from "./stripe_usage_metering_self_serve_billing_adapter";
import {
  BillingEntitlementCreateSchema,
  BillingEntitlementPatchSchema,
  EntitlementCheckInputSchema,
  F20_EVENT_SOURCE,
  F20_EVENT_TYPE,
  F20_FEATURE_ID,
  StripeWebhookInputSchema,
  type BillingEntitlementCreateInput,
  type BillingEntitlementPatchInput,
  type EntitlementCheckInput,
  type StripeWebhookInput,
} from "./stripe_usage_metering_self_serve_billing_schema";

export interface StripeUsageMeteringServiceOptions {
  usageMeters: DrizzleBillingUsageMeterRepository;
  webhookSecret?: string;
  breaker?: TenantCircuitBreaker;
}

export interface CreateBillingEntitlementResult {
  row: FeatureStateRow;
  meterRow: BillingUsageMeterRow;
  summary: WindowedUsageSummary;
  deduplicated: boolean;
  degraded: boolean;
  event: CloudEventEnvelope<Record<string, unknown>>;
  latencyMs: number;
}

export interface CheckEntitlementResult {
  allowed: boolean;
  remainingQuota: number;
  hardCapExceeded: boolean;
  currentUnits: number;
  latencyMs: number;
}

export interface VerifyWebhookResult {
  verified: true;
  eventType: string;
  eventId: string;
  timestampSec: number;
}

function isMeterRecordWrapper(
  value:
    | BillingUsageMeterRow
    | { row: BillingUsageMeterRow; deduplicated?: boolean },
): value is { row: BillingUsageMeterRow; deduplicated?: boolean } {
  return typeof value === "object" && value !== null && "row" in value;
}

export class StripeUsageMeteringBillingService {
  private readonly usageMeters: DrizzleBillingUsageMeterRepository;
  private readonly webhookSecret: string;
  private readonly breaker?: TenantCircuitBreaker;

  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    opts: StripeUsageMeteringServiceOptions,
  ) {
    this.usageMeters = opts.usageMeters;
    this.webhookSecret =
      opts.webhookSecret ??
      process.env.STRIPE_WEBHOOK_SECRET ??
      "whsec_test_default_f20";
    this.breaker = opts.breaker;
  }

  private recordLedgerSafe(entry: {
    tenantId: string;
    actorId: string;
    action: string;
    units: number;
    latencyMs: number;
    status: string;
  }): void {
    const ledger = this.usageLedger as unknown as {
      record?: (payload: Record<string, unknown>) => unknown;
    };
    if (typeof ledger.record === "function") {
      ledger.record({
        tenantId: entry.tenantId,
        actorId: entry.actorId,
        featureId: F20_FEATURE_ID,
        contract: F20_CONTRACT,
        operation: entry.action,
        statusCode: 200,
        units: entry.units,
        latencyMs: entry.latencyMs,
        status: entry.status,
      });
    }
  }

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: BillingEntitlementCreateInput;
  }): CreateBillingEntitlementResult {
    const startedAt = performance.now();
    const parsed = BillingEntitlementCreateSchema.parse(params.input);

    const recordResult = this.usageMeters.recordUsage({
      tenantId: params.tenantId,
      metricName: parsed.metricName,
      windowKey: parsed.windowKey,
      quantity: parsed.usageQuantity,
      unitPriceMicros: parsed.overageUnitPriceMicros,
      idempotencyKey: params.idempotencyKey,
    }) as
      | BillingUsageMeterRow
      | { row: BillingUsageMeterRow; deduplicated?: boolean };

    const meterRow = isMeterRecordWrapper(recordResult)
      ? recordResult.row
      : recordResult;
    const deduplicated = isMeterRecordWrapper(recordResult)
      ? Boolean(recordResult.deduplicated)
      : false;

    const windowRows = this.usageMeters.listByTenantWindow(
      params.tenantId,
      parsed.windowKey,
    );
    const summary = aggregateWindowedUsage({
      rows: windowRows,
      metricName: parsed.metricName,
      includedQuota: parsed.includedQuota,
      overageUnitPriceMicros: parsed.overageUnitPriceMicros,
      hardCap: parsed.hardCap,
    });

    const breakerOpen =
      this.breaker !== undefined &&
      typeof (
        this.breaker as unknown as { isOpen?: (tenantId: string) => boolean }
      ).isOpen === "function"
        ? (
            this.breaker as unknown as { isOpen: (tenantId: string) => boolean }
          ).isOpen(params.tenantId)
        : false;
    const degraded = Boolean(parsed.simulateDegraded) || breakerOpen;
    const status = degraded ? "degraded_fallback" : "active";

    const { row, deduplicated: repoDeduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload: {
        featureId: F20_FEATURE_ID,
        contract: F20_CONTRACT,
        actorId: params.actorId,
        planTier: parsed.planTier,
        windowKey: parsed.windowKey,
        metricName: parsed.metricName,
        usageQuantity: parsed.usageQuantity,
        includedQuota: parsed.includedQuota,
        overageUnitPriceMicros: parsed.overageUnitPriceMicros,
        hardCap: parsed.hardCap,
        meterRowId: meterRow.id,
        summary,
        deduplicated,
        degraded,
      },
    });

    const event = buildCloudEvent({
      type: F20_EVENT_TYPE,
      source: F20_EVENT_SOURCE,
      subject: row.id,
      data: {
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F20_FEATURE_ID,
        contract: F20_CONTRACT,
        planTier: parsed.planTier,
        windowKey: parsed.windowKey,
        metricName: parsed.metricName,
        meterRowId: meterRow.id,
        summary,
        deduplicated,
        degraded,
      },
    });

    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    this.recordLedgerSafe({
      tenantId: params.tenantId,
      actorId: params.actorId,
      action: "billing.entitlement.create",
      units: parsed.usageQuantity,
      latencyMs,
      status,
    });

    return {
      row,
      meterRow,
      summary,
      deduplicated: deduplicated || repoDeduplicated,
      degraded,
      event,
      latencyMs,
    };
  }

  checkEntitlement(params: {
    tenantId: string;
    actorId: string;
    input: EntitlementCheckInput;
  }): CheckEntitlementResult {
    const startedAt = performance.now();
    const parsed = EntitlementCheckInputSchema.parse(params.input);

    const windowRows = this.usageMeters.listByTenantWindow(
      params.tenantId,
      parsed.windowKey,
    );

    let currentUnits = 0;
    for (const r of windowRows) {
      if (r.metricName === parsed.metricName) {
        currentUnits += r.quantity;
      }
    }

    const projectedUnits = currentUnits + parsed.requestedUnits;
    const remainingQuota = Math.max(0, parsed.includedQuota - currentUnits);
    const hardCapExceeded =
      parsed.hardCap !== undefined ? projectedUnits > parsed.hardCap : false;
    const allowed = !hardCapExceeded;

    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    this.recordLedgerSafe({
      tenantId: params.tenantId,
      actorId: params.actorId,
      action: "billing.entitlement.check",
      units: parsed.requestedUnits,
      latencyMs,
      status: allowed ? "allowed" : "hard_cap_exceeded",
    });

    return {
      allowed,
      remainingQuota,
      hardCapExceeded,
      currentUnits,
      latencyMs,
    };
  }

  verifyWebhook(params: {
    tenantId: string;
    actorId: string;
    input: StripeWebhookInput;
    nowSec?: number;
  }): VerifyWebhookResult {
    const startedAt = performance.now();
    const parsed = StripeWebhookInputSchema.parse(params.input);
    const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);

    const verified = verifyStripeWebhookSignature({
      rawPayload: parsed.rawPayload,
      signatureHeader: parsed.signatureHeader,
      secret: this.webhookSecret,
      nowSec,
      toleranceSec: parsed.toleranceSec,
    });

    let eventType = "unknown";
    let eventId = hashPayloadSha256(parsed.rawPayload).slice(0, 24);
    try {
      const payloadObj = JSON.parse(parsed.rawPayload) as Record<
        string,
        unknown
      >;
      if (typeof payloadObj.type === "string" && payloadObj.type.length > 0) {
        eventType = payloadObj.type;
      }
      if (typeof payloadObj.id === "string" && payloadObj.id.length > 0) {
        eventId = payloadObj.id;
      }
    } catch {
      // Keep fallback eventId derived from SHA-256 of verified raw payload
    }

    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    this.recordLedgerSafe({
      tenantId: params.tenantId,
      actorId: params.actorId,
      action: `stripe.webhook.${eventType}`,
      units: 1,
      latencyMs,
      status: "verified",
    });

    return {
      verified: true,
      eventType,
      eventId,
      timestampSec: verified.timestampSec,
    };
  }

  listUsageMeters(
    tenantId: string,
    windowKey?: string,
  ): BillingUsageMeterRow[] {
    return this.usageMeters.listByTenantWindow(tenantId, windowKey);
  }

  list(tenantId: string): FeatureStateRow[] {
    return this.repo.listByTenant(tenantId);
  }

  getById(tenantId: string, id: string): FeatureStateRow | null {
    return this.repo.findById(tenantId, id);
  }

  findOwnerTenantById(id: string): string | null {
    return this.repo.findOwnerTenantById(id);
  }

  update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: BillingEntitlementPatchInput;
  }): FeatureStateRow {
    const startedAt = performance.now();
    const parsed = BillingEntitlementPatchSchema.parse(params.input);

    const existing = this.repo.findById(params.tenantId, params.id);
    if (!existing) {
      throw new Error(
        `Billing entitlement ${params.id} not found for tenant ${params.tenantId}`,
      );
    }

    const nextPayload: Record<string, unknown> = {
      ...(JSON.parse(existing.payloadJson) as Record<string, unknown>),
      ...(parsed.planTier !== undefined ? { planTier: parsed.planTier } : {}),
      ...(parsed.includedQuota !== undefined
        ? { includedQuota: parsed.includedQuota }
        : {}),
      updatedBy: params.actorId,
    };

    try {
      const updated = this.repo.updateWithOptimisticLock({
        tenantId: params.tenantId,
        id: params.id,
        expectedVersion: parsed.expectedVersion,
        status: parsed.status ?? existing.status,
        payload: nextPayload,
      });

      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      this.recordLedgerSafe({
        tenantId: params.tenantId,
        actorId: params.actorId,
        action: "billing.entitlement.update",
        units: 1,
        latencyMs,
        status: updated?.status ?? "active",
      });

      if (!updated) {
        throw new Error(`Entitlement ${params.id} update failed.`);
      }
      return updated;
    } catch (err) {
      if (err instanceof OptimisticLockError) {
        throw err;
      }
      throw err;
    }
  }

  softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
  }): FeatureStateRow | boolean {
    const startedAt = performance.now();
    const result = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    this.recordLedgerSafe({
      tenantId: params.tenantId,
      actorId: params.actorId,
      action: "billing.entitlement.delete",
      units: 1,
      latencyMs,
      status: "deleted",
    });
    return result;
  }

  streamSse(tenantId: string, id: string): string {
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      return formatSseStream([
        {
          id: `${id}:not_found`,
          event: "error",
          data: {
            featureId: F20_FEATURE_ID,
            contract: F20_CONTRACT,
            tenantId,
            id,
            error: "NOT_FOUND",
          },
        },
      ]);
    }

    const degraded = row.status === "degraded_fallback";
    return formatSseStream([
      {
        id: `${row.id}:v${row.version}`,
        event: degraded ? "billing.degraded" : "billing.snapshot",
        data: {
          featureId: F20_FEATURE_ID,
          contract: F20_CONTRACT,
          tenantId,
          id: row.id,
          version: row.version,
          status: row.status,
          degraded,
          payload: JSON.parse(row.payloadJson),
        },
      },
    ]);
  }
}
