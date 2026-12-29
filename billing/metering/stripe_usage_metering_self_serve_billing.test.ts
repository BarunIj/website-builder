import { describe, expect, it } from "vitest";
import { websiteBuilderBillingEntitlementsF20 } from "../../src/db/prod_schema";
import {
  createProdSqliteDb,
  DrizzleBillingUsageMeterRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  aggregateWindowedUsage,
  F20_CONTRACT,
  signStripeWebhookPayload,
  StripeWebhookSignatureError,
} from "./stripe_usage_metering_self_serve_billing_adapter";
import {
  F20_EVENT_TYPE,
  F20_FEATURE_ID,
} from "./stripe_usage_metering_self_serve_billing_schema";
import { StripeUsageMeteringBillingService } from "./stripe_usage_metering_self_serve_billing_service";

function createTestHarness(webhookSecret = "whsec_r36_f20_test_secret") {
  const db = createProdSqliteDb(":memory:");
  const repo = new DrizzleFeatureStateRepository(
    db,
    websiteBuilderBillingEntitlementsF20,
  );
  const usageLedger = new DrizzleUsageLedgerRepository(db);
  const usageMeters = new DrizzleBillingUsageMeterRepository(db);
  const breaker = new TenantCircuitBreaker(3, 30_000, 5_000);
  const service = new StripeUsageMeteringBillingService(repo, usageLedger, {
    usageMeters,
    webhookSecret,
    breaker,
  });
  return { db, repo, usageLedger, usageMeters, service, webhookSecret };
}

describe("R36-F20 Stripe/Usage Metering & Self-Serve Billing", () => {
  it("records idempotent metered usage and deduplicates repeated keys", () => {
    const { service } = createTestHarness();

    const first = service.create({
      tenantId: "tenant-alpha",
      actorId: "user-1",
      idempotencyKey: "idem-meter-001",
      input: {
        planTier: "pro",
        windowKey: "2026-12",
        metricName: "ai_tokens_1k",
        usageQuantity: 400,
        includedQuota: 1000,
        overageUnitPriceMicros: 2500,
      },
    });

    const second = service.create({
      tenantId: "tenant-alpha",
      actorId: "user-1",
      idempotencyKey: "idem-meter-001",
      input: {
        planTier: "pro",
        windowKey: "2026-12",
        metricName: "ai_tokens_1k",
        usageQuantity: 400,
        includedQuota: 1000,
        overageUnitPriceMicros: 2500,
      },
    });

    expect(first.summary.totalUnits).toBe(400);
    expect(second.summary.totalUnits).toBe(400);
    expect(second.row.id).toBe(first.row.id);
    expect(first.event.type).toBe(F20_EVENT_TYPE);
    expect(first.event.data.featureId).toBe(F20_FEATURE_ID);
    expect(first.event.data.contract).toBe(F20_CONTRACT);
  });

  it("aggregates windowed usage and calculates graduated overage invoice cost", () => {
    const { service } = createTestHarness();

    service.create({
      tenantId: "tenant-billing",
      actorId: "user-2",
      idempotencyKey: "idem-win-1",
      input: {
        planTier: "pro",
        windowKey: "2026-12",
        metricName: "ai_tokens_1k",
        usageQuantity: 700,
        includedQuota: 1000,
        overageUnitPriceMicros: 2500,
      },
    });

    const overageResult = service.create({
      tenantId: "tenant-billing",
      actorId: "user-2",
      idempotencyKey: "idem-win-2",
      input: {
        planTier: "pro",
        windowKey: "2026-12",
        metricName: "ai_tokens_1k",
        usageQuantity: 550,
        includedQuota: 1000,
        overageUnitPriceMicros: 2500,
      },
    });

    expect(overageResult.summary.totalUnits).toBe(1250);
    expect(overageResult.summary.includedUsed).toBe(1000);
    expect(overageResult.summary.overageUnits).toBe(250);
    expect(overageResult.summary.estimatedCostUsd).toBe(0.625);
    expect(overageResult.summary.hardCapExceeded).toBe(false);

    const direct = aggregateWindowedUsage({
      rows: service.listUsageMeters("tenant-billing", "2026-12"),
      metricName: "ai_tokens_1k",
      includedQuota: 1000,
      overageUnitPriceMicros: 4000,
      hardCap: 1200,
    });
    expect(direct.estimatedCostUsd).toBe(1);
    expect(direct.hardCapExceeded).toBe(true);
  });

  it("enforces hardCap and satisfies < 10ms entitlement check SLA", () => {
    const { service } = createTestHarness();

    service.create({
      tenantId: "tenant-sla",
      actorId: "user-sla",
      idempotencyKey: "idem-sla-seed",
      input: {
        planTier: "free",
        windowKey: "2026-12",
        metricName: "ai_tokens_1k",
        usageQuantity: 950,
        includedQuota: 1000,
        overageUnitPriceMicros: 2500,
        hardCap: 1000,
      },
    });

    const allowedCheck = service.checkEntitlement({
      tenantId: "tenant-sla",
      actorId: "user-sla",
      input: {
        metricName: "ai_tokens_1k",
        windowKey: "2026-12",
        requestedUnits: 50,
        includedQuota: 1000,
        hardCap: 1000,
      },
    });
    expect(allowedCheck.allowed).toBe(true);
    expect(allowedCheck.hardCapExceeded).toBe(false);
    expect(allowedCheck.remainingQuota).toBe(50);
    expect(allowedCheck.currentUnits).toBe(950);
    expect(allowedCheck.latencyMs).toBeLessThan(10);

    const blockedCheck = service.checkEntitlement({
      tenantId: "tenant-sla",
      actorId: "user-sla",
      input: {
        metricName: "ai_tokens_1k",
        windowKey: "2026-12",
        requestedUnits: 51,
        includedQuota: 1000,
        hardCap: 1000,
      },
    });
    expect(blockedCheck.allowed).toBe(false);
    expect(blockedCheck.hardCapExceeded).toBe(true);
    expect(blockedCheck.latencyMs).toBeLessThan(10);
  });

  it("verifies valid Stripe HMAC-SHA256 webhook signatures", () => {
    const { service, webhookSecret } = createTestHarness();
    const nowSec = 1_766_100_000;
    const rawPayload = JSON.stringify({
      id: "evt_stripe_f20_001",
      type: "invoice.paid",
      data: { object: { amount_paid: 4900 } },
    });
    const signatureHeader = signStripeWebhookPayload(
      rawPayload,
      webhookSecret,
      nowSec - 15,
    );

    const result = service.verifyWebhook({
      tenantId: "tenant-webhook",
      actorId: "stripe-system",
      nowSec,
      input: {
        rawPayload,
        signatureHeader,
        toleranceSec: 300,
      },
    });

    expect(result.verified).toBe(true);
    expect(result.eventType).toBe("invoice.paid");
    expect(result.eventId).toBe("evt_stripe_f20_001");
    expect(result.timestampSec).toBe(nowSec - 15);
  });

  it("rejects tampered, expired, and malformed Stripe webhook headers", () => {
    const { service, webhookSecret } = createTestHarness();
    const nowSec = 1_766_100_000;
    const rawPayload = JSON.stringify({
      id: "evt_stripe_f20_bad",
      type: "invoice.payment_failed",
    });

    const validHeader = signStripeWebhookPayload(
      rawPayload,
      webhookSecret,
      nowSec,
    );
    const tamperedPayload = JSON.stringify({
      id: "evt_stripe_f20_bad",
      type: "invoice.paid",
    });

    expect(() =>
      service.verifyWebhook({
        tenantId: "tenant-webhook",
        actorId: "stripe-system",
        nowSec,
        input: {
          rawPayload: tamperedPayload,
          signatureHeader: validHeader,
          toleranceSec: 300,
        },
      }),
    ).toThrowError(StripeWebhookSignatureError);

    try {
      service.verifyWebhook({
        tenantId: "tenant-webhook",
        actorId: "stripe-system",
        nowSec,
        input: {
          rawPayload: tamperedPayload,
          signatureHeader: validHeader,
          toleranceSec: 300,
        },
      });
    } catch (err) {
      expect((err as StripeWebhookSignatureError).code).toBe(
        "INVALID_SIGNATURE",
      );
    }

    const expiredHeader = signStripeWebhookPayload(
      rawPayload,
      webhookSecret,
      nowSec - 600,
    );
    try {
      service.verifyWebhook({
        tenantId: "tenant-webhook",
        actorId: "stripe-system",
        nowSec,
        input: {
          rawPayload,
          signatureHeader: expiredHeader,
          toleranceSec: 300,
        },
      });
      throw new Error("Expected TIMESTAMP_EXPIRED");
    } catch (err) {
      expect(err).toBeInstanceOf(StripeWebhookSignatureError);
      expect((err as StripeWebhookSignatureError).code).toBe(
        "TIMESTAMP_EXPIRED",
      );
    }

    try {
      service.verifyWebhook({
        tenantId: "tenant-webhook",
        actorId: "stripe-system",
        nowSec,
        input: {
          rawPayload,
          signatureHeader: "invalid-header-format",
          toleranceSec: 300,
        },
      });
      throw new Error("Expected MALFORMED_HEADER");
    } catch (err) {
      expect(err).toBeInstanceOf(StripeWebhookSignatureError);
      expect((err as StripeWebhookSignatureError).code).toBe(
        "MALFORMED_HEADER",
      );
    }
  });

  it("isolates metered usage and entitlements across tenants", () => {
    const { service } = createTestHarness();

    const a = service.create({
      tenantId: "tenant-a",
      actorId: "user-a",
      idempotencyKey: "idem-iso-a",
      input: {
        planTier: "enterprise",
        windowKey: "2026-12",
        metricName: "ai_tokens_1k",
        usageQuantity: 5000,
        includedQuota: 10000,
        overageUnitPriceMicros: 1500,
      },
    });

    service.create({
      tenantId: "tenant-b",
      actorId: "user-b",
      idempotencyKey: "idem-iso-b",
      input: {
        planTier: "free",
        windowKey: "2026-12",
        metricName: "ai_tokens_1k",
        usageQuantity: 100,
        includedQuota: 500,
        overageUnitPriceMicros: 2500,
      },
    });

    expect(service.getById("tenant-b", a.row.id)).toBeNull();
    expect(service.findOwnerTenantById(a.row.id)).toBe("tenant-a");
    expect(service.listUsageMeters("tenant-a", "2026-12")).toHaveLength(1);
    expect(service.listUsageMeters("tenant-b", "2026-12")).toHaveLength(1);
    expect(
      service.checkEntitlement({
        tenantId: "tenant-b",
        actorId: "user-b",
        input: {
          metricName: "ai_tokens_1k",
          windowKey: "2026-12",
          requestedUnits: 10,
          includedQuota: 500,
        },
      }).currentUnits,
    ).toBe(100);
  });

  it("raises OptimisticLockError on stale expectedVersion update", () => {
    const { service } = createTestHarness();

    const created = service.create({
      tenantId: "tenant-lock",
      actorId: "user-lock",
      idempotencyKey: "idem-lock-1",
      input: {
        planTier: "pro",
        windowKey: "2026-12",
        metricName: "ai_tokens_1k",
        usageQuantity: 10,
        includedQuota: 1000,
        overageUnitPriceMicros: 2500,
      },
    });

    const updated = service.update({
      tenantId: "tenant-lock",
      actorId: "user-lock",
      id: created.row.id,
      input: {
        expectedVersion: created.row.version,
        planTier: "enterprise",
        includedQuota: 5000,
      },
    });
    expect(updated.version).toBe(created.row.version + 1);

    expect(() =>
      service.update({
        tenantId: "tenant-lock",
        actorId: "user-lock",
        id: created.row.id,
        input: {
          expectedVersion: created.row.version,
          status: "past_due",
        },
      }),
    ).toThrowError(OptimisticLockError);
  });

  it("supports degraded_fallback mode and emits formatted SSE stream", () => {
    const { service } = createTestHarness();

    const degraded = service.create({
      tenantId: "tenant-degraded",
      actorId: "user-d",
      idempotencyKey: "idem-degraded-1",
      input: {
        planTier: "pro",
        windowKey: "2026-12",
        metricName: "ai_tokens_1k",
        usageQuantity: 25,
        includedQuota: 1000,
        overageUnitPriceMicros: 2500,
        simulateDegraded: true,
      },
    });

    expect(degraded.degraded).toBe(true);
    expect(degraded.row.status).toBe("degraded_fallback");

    const sse = service.streamSse("tenant-degraded", degraded.row.id);
    expect(sse).toContain("event: billing.degraded");
    expect(sse).toContain(`"featureId":"${F20_FEATURE_ID}"`);
    expect(sse).toContain(`"contract":"${F20_CONTRACT}"`);
  });
});

it("counts earlier receipts beyond the 500 row list limit without crossing tenants", () => {
  const { db, service, usageMeters } = createTestHarness();
  try {
    const fixture = {
      tenantId: "one",
      metricName: "compute",
      windowKey: "2026-12",
      quantity: 1,
      unitPriceMicros: 100,
    };
    for (let i = 0; i < 501; i++)
      usageMeters.recordUsage({ ...fixture, idempotencyKey: "event-" + i });
    usageMeters.recordUsage({
      ...fixture,
      idempotencyKey: "extra",
      tenantId: "two",
    });
    expect(usageMeters.sumUsage("one", "2026-12", "compute")).toBe(501);
    expect(
      service.checkEntitlement({
        tenantId: "one",
        actorId: "admin",
        input: {
          metricName: "compute",
          windowKey: "2026-12",
          requestedUnits: 1,
          includedQuota: 500,
          hardCap: 501,
        },
      }).allowed,
    ).toBe(false);
  } finally {
    db.$client.close();
  }
});
