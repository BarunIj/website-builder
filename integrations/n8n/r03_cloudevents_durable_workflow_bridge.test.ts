import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import * as schema from "../../src/db/prod_schema";
import {
  createProdSqliteDb,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  DrizzleWorkflowOutboxRepository,
  OptimisticLockError,
} from "../../src/server/prod/db_repositories";
import {
  sha256Checksum,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  computeRetryBackoffMs,
  verifyWorkflowBridgeSignature,
} from "./r03_cloudevents_durable_workflow_bridge_adapter";
import { R36_F13_CLOUDEVENT_TYPE } from "./r03_cloudevents_durable_workflow_bridge_schema";
import { R03CloudEventsDurableWorkflowBridgeService } from "./r03_cloudevents_durable_workflow_bridge_service";

function createHarness(options?: {
  signingSecret?: string;
  breaker?: TenantCircuitBreaker;
}) {
  const db = createProdSqliteDb(":memory:");
  const repo = new DrizzleFeatureStateRepository(
    db,
    schema.websiteBuilderCloudeventsOutboxF13,
  );
  const usageLedger = new DrizzleUsageLedgerRepository(db);
  const workflowOutbox = new DrizzleWorkflowOutboxRepository(db);
  const service = new R03CloudEventsDurableWorkflowBridgeService(
    repo,
    usageLedger,
    {
      signingSecret: options?.signingSecret ?? "test-secret-r36-f13",
      workflowOutbox,
      breaker: options?.breaker,
    },
  );
  return { db, repo, usageLedger, workflowOutbox, service };
}

describe("R36-F13 R03 CloudEvents & Durable Workflow Bridge", () => {
  it("enqueues durable outbox row on create and dispatches with SHA-256 receipt", () => {
    const { service } = createHarness();
    const baseMs = 1_760_000_000_000;
    const payloadData = { orderId: "ord-101", amountCents: 4500 };

    const created = service.create({
      tenantId: "tenant-alpha",
      actorId: "actor-1",
      idempotencyKey: "idem-deliver-1",
      input: {
        workflowId: "wf-order-sync",
        targetUrl: "https://hooks.example.com/n8n/orders",
        eventType: "order.created",
        data: payloadData,
        maxRetries: 3,
      },
      nowMs: baseMs,
    });

    expect(created.deduplicated).toBe(false);
    expect(created.degradedFallback).toBe(false);
    expect(created.outboxRow).not.toBeNull();
    expect(created.record.status).toBe("queued");
    expect(created.record.dataHash).toBe(sha256Checksum(payloadData));

    const outboxBefore = service.listOutbox("tenant-alpha");
    expect(outboxBefore).toHaveLength(1);
    expect(outboxBefore[0]?.status).toBe("pending");

    const dispatched = service.pollAndDispatchOutbox({
      tenantId: "tenant-alpha",
      actorId: "actor-worker",
      limit: 10,
      nowMs: baseMs + 50,
    });

    expect(dispatched.polled).toBe(1);
    expect(dispatched.delivered).toBe(1);
    expect(dispatched.retried).toBe(0);
    expect(dispatched.deadLettered).toBe(0);
    expect(dispatched.circuitOpenSkipped).toBe(0);
    expect(dispatched.receipts).toHaveLength(1);
    expect(dispatched.receipts[0]?.receiptHash).toMatch(/^[a-f0-9]{64}$/);

    const outboxAfter = service.listOutbox("tenant-alpha");
    expect(outboxAfter[0]?.status).toBe("delivered");
    expect(outboxAfter[0]?.receiptHash).toBe(
      dispatched.receipts[0]?.receiptHash,
    );
  });

  it("retries with exponential backoff and moves to dead_letter after maxRetries", () => {
    const { service } = createHarness({
      breaker: new TenantCircuitBreaker(10, 60_000, 60_000),
    });
    const baseMs = 1_760_000_010_000;
    const failingUrl = "https://hooks.example.com/flaky";

    const b1 = computeRetryBackoffMs({ attempt: 1, seedKey: "seed-a" });
    const b2 = computeRetryBackoffMs({ attempt: 2, seedKey: "seed-a" });
    const b3 = computeRetryBackoffMs({ attempt: 3, seedKey: "seed-a" });
    expect(b2).toBeGreaterThan(b1);
    expect(b3).toBeGreaterThan(b2);

    service.create({
      tenantId: "tenant-dlq",
      actorId: "actor-1",
      idempotencyKey: "idem-dlq-1",
      input: {
        workflowId: "wf-dlq",
        targetUrl: failingUrl,
        eventType: "invoice.failed",
        data: { invoiceId: "inv-99" },
        maxRetries: 3,
      },
      nowMs: baseMs,
    });

    const first = service.pollAndDispatchOutbox({
      tenantId: "tenant-dlq",
      actorId: "worker",
      nowMs: baseMs,
      failTargetUrls: [failingUrl],
    });
    expect(first.retried).toBe(1);
    expect(first.deadLettered).toBe(0);
    const afterFirst = service.listOutbox("tenant-dlq")[0];
    expect(afterFirst?.status).toBe("pending");
    expect(afterFirst?.attempts).toBe(1);
    expect((afterFirst?.nextAttemptAt ?? 0) - baseMs).toBeGreaterThanOrEqual(
      100,
    );

    const notYetDue = service.pollAndDispatchOutbox({
      tenantId: "tenant-dlq",
      actorId: "worker",
      nowMs: baseMs + 10,
      failTargetUrls: [failingUrl],
    });
    expect(notYetDue.polled).toBe(0);

    const secondTime = (afterFirst?.nextAttemptAt ?? baseMs) + 1;
    const second = service.pollAndDispatchOutbox({
      tenantId: "tenant-dlq",
      actorId: "worker",
      nowMs: secondTime,
      failTargetUrls: [failingUrl],
    });
    expect(second.retried).toBe(1);
    expect(second.deadLettered).toBe(0);
    const afterSecond = service.listOutbox("tenant-dlq")[0];
    expect(afterSecond?.attempts).toBe(2);
    expect((afterSecond?.nextAttemptAt ?? 0) - secondTime).toBeGreaterThan(
      (afterFirst?.nextAttemptAt ?? 0) - baseMs,
    );

    const thirdTime = (afterSecond?.nextAttemptAt ?? secondTime) + 1;
    const third = service.pollAndDispatchOutbox({
      tenantId: "tenant-dlq",
      actorId: "worker",
      nowMs: thirdTime,
      failTargetUrls: [failingUrl],
    });
    expect(third.retried).toBe(0);
    expect(third.deadLettered).toBe(1);
    const afterThird = service.listOutbox("tenant-dlq")[0];
    expect(afterThird?.status).toBe("dead_letter");
    expect(afterThird?.attempts).toBe(3);
  });

  it("isolates circuit breaker state per target URL", () => {
    let clock = 1_760_000_020_000;
    const breaker = new TenantCircuitBreaker(2, 30_000, 30_000, () => clock);
    const { service } = createHarness({ breaker });
    const targetA = "https://target-a.example.com/webhook";
    const targetB = "https://target-b.example.com/webhook";

    service.create({
      tenantId: "tenant-cb",
      actorId: "actor-1",
      idempotencyKey: "cb-a-1",
      input: {
        workflowId: "wf-a1",
        targetUrl: targetA,
        eventType: "sync.a",
        data: { idx: 1 },
        maxRetries: 5,
      },
      nowMs: clock,
    });
    service.create({
      tenantId: "tenant-cb",
      actorId: "actor-1",
      idempotencyKey: "cb-a-2",
      input: {
        workflowId: "wf-a2",
        targetUrl: targetA,
        eventType: "sync.a",
        data: { idx: 2 },
        maxRetries: 5,
      },
      nowMs: clock,
    });
    service.create({
      tenantId: "tenant-cb",
      actorId: "actor-1",
      idempotencyKey: "cb-a-3",
      input: {
        workflowId: "wf-a3",
        targetUrl: targetA,
        eventType: "sync.a",
        data: { idx: 3 },
        maxRetries: 5,
      },
      nowMs: clock,
    });
    service.create({
      tenantId: "tenant-cb",
      actorId: "actor-1",
      idempotencyKey: "cb-b-1",
      input: {
        workflowId: "wf-b1",
        targetUrl: targetB,
        eventType: "sync.b",
        data: { idx: 1 },
        maxRetries: 5,
      },
      nowMs: clock,
    });

    const result = service.pollAndDispatchOutbox({
      tenantId: "tenant-cb",
      actorId: "worker",
      limit: 10,
      nowMs: clock,
      failTargetUrls: [targetA],
    });

    expect(result.polled).toBe(4);
    expect(result.retried).toBe(2);
    expect(result.circuitOpenSkipped).toBe(1);
    expect(result.delivered).toBe(1);
    expect(result.receipts[0]?.targetUrl).toBe(targetB);

    clock += 1;
    expect(breaker.isOpen(`tenant-cb:${targetA}`)).toBe(true);
    expect(breaker.isOpen(`tenant-cb:${targetB}`)).toBe(false);
  });

  it("verifies HMAC-SHA256 signatures with timingSafeEqual and rejects tampering", () => {
    const signingSecret = "super-secret-signing-key";
    const { service } = createHarness({ signingSecret });

    const created = service.create({
      tenantId: "tenant-sig",
      actorId: "actor-1",
      idempotencyKey: "idem-sig-1",
      input: {
        workflowId: "wf-sig",
        targetUrl: "https://hooks.example.com/secure",
        eventType: "payment.captured",
        data: { paymentId: "pay-42", amount: 9900 },
        maxRetries: 3,
      },
    });

    const { envelopeJson, signatureHex } = created.record;
    expect(
      verifyWorkflowBridgeSignature({
        rawBody: envelopeJson,
        signatureHex,
        signingSecret,
      }),
    ).toBe(true);

    const tamperedBody = envelopeJson.replace("9900", "1");
    expect(
      verifyWorkflowBridgeSignature({
        rawBody: tamperedBody,
        signatureHex,
        signingSecret,
      }),
    ).toBe(false);

    const tamperedSig =
      signatureHex.slice(0, -1) + (signatureHex.endsWith("0") ? "1" : "0");
    expect(
      verifyWorkflowBridgeSignature({
        rawBody: envelopeJson,
        signatureHex: tamperedSig,
        signingSecret,
      }),
    ).toBe(false);

    expect(
      verifyWorkflowBridgeSignature({
        rawBody: envelopeJson,
        signatureHex,
        signingSecret: "wrong-secret",
      }),
    ).toBe(false);
  });

  it("meets SLA target (< 50ms per enqueue across 50 enqueues)", () => {
    const { service } = createHarness();
    const durations: number[] = [];

    for (let i = 0; i < 50; i++) {
      const start = performance.now();
      service.create({
        tenantId: "tenant-sla",
        actorId: "actor-sla",
        idempotencyKey: `idem-sla-${i}`,
        input: {
          workflowId: `wf-sla-${i}`,
          targetUrl: "https://hooks.example.com/sla",
          eventType: "benchmark.enqueue",
          data: { index: i, ok: true },
          maxRetries: 3,
        },
      });
      durations.push(performance.now() - start);
    }

    const maxDurationMs = Math.max(...durations);
    expect(maxDurationMs).toBeLessThan(50);
    expect(service.listOutbox("tenant-sla")).toHaveLength(50);
  });

  it("handles idempotency deduplication, degraded fallback, CRUD, optimistic lock, and SSE", () => {
    const { service } = createHarness();
    const first = service.create({
      tenantId: "tenant-crud",
      actorId: "actor-1",
      idempotencyKey: "idem-dup-1",
      input: {
        workflowId: "wf-dup",
        targetUrl: "https://hooks.example.com/dup",
        eventType: "site.published",
        data: { siteId: "site-1" },
        maxRetries: 3,
        simulateDegraded: true,
      },
    });
    expect(first.deduplicated).toBe(false);
    expect(first.degradedFallback).toBe(true);
    expect(first.record.status).toBe("degraded_fallback");

    const duplicate = service.create({
      tenantId: "tenant-crud",
      actorId: "actor-1",
      idempotencyKey: "idem-dup-1",
      input: {
        workflowId: "wf-dup",
        targetUrl: "https://hooks.example.com/dup",
        eventType: "site.published",
        data: { siteId: "site-1" },
        maxRetries: 3,
      },
    });
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.outboxRow).toBeNull();
    expect(duplicate.record.id).toBe(first.record.id);
    expect(service.listOutbox("tenant-crud")).toHaveLength(1);

    expect(service.findOwnerTenantById(first.record.id)).toBe("tenant-crud");
    expect(service.getById("other-tenant", first.record.id)).toBeNull();
    expect(service.getById("tenant-crud", first.record.id)?.id).toBe(
      first.record.id,
    );

    const updated = service.update({
      tenantId: "tenant-crud",
      actorId: "actor-1",
      id: first.record.id,
      patch: {
        expectedVersion: 1,
        status: "queued",
        targetUrl: "https://hooks.example.com/dup-v2",
      },
    });
    expect(updated?.version).toBe(2);
    expect(updated?.status).toBe("queued");
    expect(updated?.targetUrl).toBe("https://hooks.example.com/dup-v2");

    expect(() =>
      service.update({
        tenantId: "tenant-crud",
        actorId: "actor-1",
        id: first.record.id,
        patch: {
          expectedVersion: 1,
          status: "delivered",
        },
      }),
    ).toThrow(OptimisticLockError);

    const sse = service.streamSse("tenant-crud");
    expect(sse).toContain(`event: ${R36_F13_CLOUDEVENT_TYPE}`);
    expect(sse).toContain(first.record.eventId);

    const deleted = service.softDelete({
      tenantId: "tenant-crud",
      actorId: "actor-1",
      id: first.record.id,
    });
    expect(deleted).toBe(true);
    expect(service.getById("tenant-crud", first.record.id)).toBeNull();
    expect(service.list("tenant-crud")).toHaveLength(0);
  });
});
