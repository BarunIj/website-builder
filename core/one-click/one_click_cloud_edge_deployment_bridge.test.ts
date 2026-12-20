import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import * as schema from "../../src/db/prod_schema";
import {
  createProdSqliteDb,
  DrizzleDurableQueueRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
} from "../../src/server/prod/db_repositories";
import {
  hmacSha256Hex,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import { verifyWebhookSignature } from "./one_click_cloud_edge_deployment_bridge_adapter";
import {
  type CloudEdgeDeploymentPayload,
  F07_FEATURE_ID,
  OneClickCloudEdgeDeploymentBridgeService,
} from "./one_click_cloud_edge_deployment_bridge_service";

function createTestHarness(options?: {
  webhookSigningSecret?: string;
  breaker?: TenantCircuitBreaker;
  retryBaseMs?: number;
}) {
  const db = createProdSqliteDb(":memory:");
  const repo = new DrizzleFeatureStateRepository(
    db,
    schema.websiteBuilderCoreF07StateF07,
  );
  const usageLedger = new DrizzleUsageLedgerRepository(db);
  const durableQueue = new DrizzleDurableQueueRepository(db);
  const service = new OneClickCloudEdgeDeploymentBridgeService(
    repo,
    usageLedger,
    {
      durableQueue,
      webhookSigningSecret: options?.webhookSigningSecret,
      breaker: options?.breaker,
      retryBaseMs: options?.retryBaseMs,
    },
  );
  return { db, repo, usageLedger, durableQueue, service };
}

describe("R36-F07 One-Click Cloud/Edge Deployment Bridge (Production Depth)", () => {
  it("enqueues durable SQLite jobs on create, claims, and acks cleanly", () => {
    const { service, usageLedger } = createTestHarness();
    const tenantId = "tenant-alpha";
    const actorId = "actor-ops-1";

    const created = service.create({
      tenantId,
      actorId,
      idempotencyKey: "idem-queue-ack-1",
      input: {
        projectId: "marketing-site",
        targetProvider: "cloudflare-pages",
        region: "iad",
        artifactDigest: "sha256:abcdef0123456789",
        maxRetries: 3,
      },
    });

    expect(created.deduplicated).toBe(false);
    expect(created.degraded).toBe(false);

    const queuedBefore = service.listQueueJobs(tenantId);
    expect(queuedBefore).toHaveLength(1);
    expect(queuedBefore[0]?.status).toBe("pending");
    expect(queuedBefore[0]?.targetKey).toBe("cloudflare-pages:iad");
    expect(queuedBefore[0]?.deploymentId).toBe(created.row.id);

    const batch = service.processQueueBatch({
      tenantId,
      actorId,
      nowMs: Date.now() + 1_000,
    });

    expect(batch.processed).toBe(1);
    expect(batch.acked).toBe(1);
    expect(batch.retried).toBe(0);
    expect(batch.deadLettered).toBe(0);
    expect(batch.items[0]?.status).toBe("acked");
    expect(batch.items[0]?.attempts).toBe(1);

    const queuedAfter = service.listQueueJobs(tenantId);
    expect(queuedAfter[0]?.status).toBe("acked");

    const ledgerEntries = usageLedger.listByTenant(tenantId, F07_FEATURE_ID);
    expect(
      ledgerEntries.some((entry) => entry.operation === "queue:process_batch"),
    ).toBe(true);
  });

  it("applies exponential jitter backoff on nack and transitions to dead_letter (DLQ) after maxRetries", () => {
    let clockMs = 1_700_000_000_000;
    const breaker = new TenantCircuitBreaker(10, 30_000, 30_000, () => clockMs);
    const { service } = createTestHarness({ breaker, retryBaseMs: 250 });
    const tenantId = "tenant-dlq";
    const actorId = "actor-dlq";

    service.create({
      tenantId,
      actorId,
      idempotencyKey: "idem-dlq-1",
      input: {
        projectId: "checkout-edge",
        targetProvider: "vercel",
        region: "iad",
        artifactDigest: "sha256:1122334455667788",
        maxRetries: 3,
      },
    });

    // Attempt 1 fails -> retried with backoff
    const attempt1Now = Date.now() + 1_000;
    clockMs = attempt1Now;
    const batch1 = service.processQueueBatch({
      tenantId,
      actorId,
      nowMs: attempt1Now,
      failTargets: ["vercel:iad"],
    });
    expect(batch1.processed).toBe(1);
    expect(batch1.retried).toBe(1);
    expect(batch1.deadLettered).toBe(0);
    const jobAfter1 = batch1.items[0]!;
    expect(jobAfter1.status).toBe("pending");
    expect(jobAfter1.attempts).toBe(1);
    const backoff1 = jobAfter1.nextAttemptAt - attempt1Now;
    expect(backoff1).toBeGreaterThanOrEqual(500);

    // Claiming before nextAttemptAt yields zero ready jobs
    const prematureBatch = service.processQueueBatch({
      tenantId,
      actorId,
      nowMs: attempt1Now + 10,
      failTargets: ["vercel:iad"],
    });
    expect(prematureBatch.processed).toBe(0);

    // Attempt 2 fails -> retried with larger exponential backoff
    const attempt2Now = jobAfter1.nextAttemptAt;
    clockMs = attempt2Now;
    const batch2 = service.processQueueBatch({
      tenantId,
      actorId,
      nowMs: attempt2Now,
      failTargets: ["vercel:iad"],
    });
    expect(batch2.processed).toBe(1);
    expect(batch2.retried).toBe(1);
    expect(batch2.deadLettered).toBe(0);
    const jobAfter2 = batch2.items[0]!;
    expect(jobAfter2.status).toBe("pending");
    expect(jobAfter2.attempts).toBe(2);
    const backoff2 = jobAfter2.nextAttemptAt - attempt2Now;
    expect(backoff2).toBeGreaterThan(backoff1);

    // Attempt 3 hits maxRetries (3) -> transitions to dead_letter (DLQ)
    const attempt3Now = jobAfter2.nextAttemptAt;
    clockMs = attempt3Now;
    const batch3 = service.processQueueBatch({
      tenantId,
      actorId,
      nowMs: attempt3Now,
      failTargets: ["vercel:iad"],
    });
    expect(batch3.processed).toBe(1);
    expect(batch3.retried).toBe(0);
    expect(batch3.deadLettered).toBe(1);
    const jobAfter3 = batch3.items[0]!;
    expect(jobAfter3.status).toBe("dead_letter");
    expect(jobAfter3.attempts).toBe(3);
    expect(jobAfter3.lastError).toContain("vercel:iad");

    // Exhausted DLQ job is never claimed again
    const afterDlqBatch = service.processQueueBatch({
      tenantId,
      actorId,
      nowMs: attempt3Now + 600_000,
    });
    expect(afterDlqBatch.processed).toBe(0);
  });

  it("isolates circuit breakers per downstream target so failing vercel:iad never trips cloudflare-pages:iad", () => {
    let clockMs = Date.now() + 1_000;
    const breaker = new TenantCircuitBreaker(2, 30_000, 30_000, () => clockMs);
    const { service } = createTestHarness({ breaker });
    const tenantId = "tenant-isolation";
    const actorId = "actor-isolation";

    // Enqueue 3 vercel:iad jobs and 1 cloudflare-pages:iad job
    for (let i = 1; i <= 3; i += 1) {
      service.create({
        tenantId,
        actorId,
        idempotencyKey: `idem-vercel-${i}`,
        input: {
          projectId: `app-vercel-${i}`,
          targetProvider: "vercel",
          region: "iad",
          artifactDigest: `sha256:vercel000000000${i}`,
          maxRetries: 3,
        },
      });
    }

    service.create({
      tenantId,
      actorId,
      idempotencyKey: "idem-cf-1",
      input: {
        projectId: "app-cf-1",
        targetProvider: "cloudflare-pages",
        region: "iad",
        artifactDigest: "sha256:cfpages000000001",
        maxRetries: 3,
      },
    });

    clockMs = Date.now() + 2_000;
    const batch = service.processQueueBatch({
      tenantId,
      actorId,
      limit: 10,
      nowMs: clockMs,
      failTargets: ["vercel:iad"],
    });

    expect(batch.processed).toBe(4);
    expect(batch.acked).toBe(1);
    expect(batch.retried).toBe(3);

    expect(breaker.isOpen(`${tenantId}:vercel:iad`)).toBe(true);
    expect(breaker.isOpen(`${tenantId}:cloudflare-pages:iad`)).toBe(false);

    const cfItem = batch.items.find(
      (item) => item.targetKey === "cloudflare-pages:iad",
    );
    expect(cfItem?.status).toBe("acked");

    const openBreakerItem = batch.items.find(
      (item) =>
        item.targetKey === "vercel:iad" &&
        item.lastError?.includes("Circuit breaker open"),
    );
    expect(openBreakerItem).toBeDefined();

    // Synchronous create() for cloudflare-pages:iad still succeeds without degradation
    const healthyCreate = service.create({
      tenantId,
      actorId,
      idempotencyKey: "idem-cf-2",
      input: {
        projectId: "app-cf-2",
        targetProvider: "cloudflare-pages",
        region: "iad",
        artifactDigest: "sha256:cfpages000000002",
        maxRetries: 3,
      },
    });
    expect(healthyCreate.degraded).toBe(false);
    expect(healthyCreate.row.status).toBe("deployed");

    // Synchronous create() for tripped vercel:iad degrades cleanly
    const degradedCreate = service.create({
      tenantId,
      actorId,
      idempotencyKey: "idem-vercel-degraded",
      input: {
        projectId: "app-vercel-4",
        targetProvider: "vercel",
        region: "iad",
        artifactDigest: "sha256:vercel0000000004",
        maxRetries: 3,
      },
    });
    expect(degradedCreate.degraded).toBe(true);
    expect(degradedCreate.row.status).toBe("degraded_fallback");
  });

  it("verifies HMAC-SHA256 webhook signatures with timingSafeEqual and rejects tampered or weak secrets", () => {
    const secret = crypto.randomBytes(32).toString("hex");
    const { service } = createTestHarness({ webhookSigningSecret: secret });

    const created = service.create({
      tenantId: "tenant-webhook",
      actorId: "actor-webhook",
      idempotencyKey: "idem-webhook-1",
      input: {
        projectId: "docs-portal",
        targetProvider: "fly-io",
        region: "ewr",
        artifactDigest: "sha256:9988776655443322",
        webhookUrl: "https://hooks.example.test/r36-f07",
      },
    });

    const payload = JSON.parse(
      created.row.payloadJson,
    ) as CloudEdgeDeploymentPayload;
    expect(payload.webhookDispatch).not.toBeNull();

    const serializedEvent = JSON.stringify(payload.webhookDispatch!.event);
    const fullHeaderSignature = payload.webhookDispatch!.signature;
    const rawHexSignature = hmacSha256Hex(serializedEvent, secret);

    // Valid signatures (both prefixed and raw hex)
    expect(
      verifyWebhookSignature(serializedEvent, fullHeaderSignature, secret),
    ).toBe(true);
    expect(
      verifyWebhookSignature(serializedEvent, rawHexSignature, secret),
    ).toBe(true);

    // Tampered payload
    expect(
      verifyWebhookSignature(
        `${serializedEvent} `,
        fullHeaderSignature,
        secret,
      ),
    ).toBe(false);

    // Tampered signature (single hex nibble flipped)
    const flippedFirstChar = rawHexSignature.startsWith("a") ? "b" : "a";
    const tamperedHex = `${flippedFirstChar}${rawHexSignature.slice(1)}`;
    expect(verifyWebhookSignature(serializedEvent, tamperedHex, secret)).toBe(
      false,
    );

    // Mismatched signature length
    expect(verifyWebhookSignature(serializedEvent, "deadbeef", secret)).toBe(
      false,
    );

    // Fail-closed when secret < 32 chars
    const shortSecret = crypto.randomBytes(8).toString("hex"); // 16 chars
    const shortSig = hmacSha256Hex(serializedEvent, shortSecret);
    expect(verifyWebhookSignature(serializedEvent, shortSig, shortSecret)).toBe(
      false,
    );
  });

  it("prevents duplicate deployments and duplicate queue jobs under Idempotency-Key retries", () => {
    const { service } = createTestHarness();
    const tenantId = "tenant-idem";
    const actorId = "actor-idem";
    const idempotencyKey = "idem-no-dup-side-effects";

    const first = service.create({
      tenantId,
      actorId,
      idempotencyKey,
      input: {
        projectId: "landing-v1",
        targetProvider: "docker-edge",
        region: "fra",
        artifactDigest: "sha256:fedcba9876543210",
      },
    });

    const second = service.create({
      tenantId,
      actorId,
      idempotencyKey,
      input: {
        projectId: "landing-v1",
        targetProvider: "docker-edge",
        region: "fra",
        artifactDigest: "sha256:fedcba9876543210",
      },
    });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.row.id).toBe(first.row.id);
    expect(service.list(tenantId)).toHaveLength(1);
    expect(service.listQueueJobs(tenantId)).toHaveLength(1);
  });

  it("sustains 100 deployment triggers in under 500ms against real SQLite", () => {
    const { service } = createTestHarness();
    const tenantId = "tenant-perf";
    const actorId = "actor-perf";

    const startedAt = performance.now();
    for (let i = 0; i < 100; i += 1) {
      service.create({
        tenantId,
        actorId,
        idempotencyKey: `idem-perf-${i}`,
        input: {
          projectId: `perf-site-${i}`,
          targetProvider: i % 2 === 0 ? "cloudflare-pages" : "vercel",
          region: "iad",
          artifactDigest: `sha256:perf00000000${String(i).padStart(4, "0")}`,
        },
      });
    }
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(500);
    expect(service.listQueueJobs(tenantId)).toHaveLength(100);
  });

  it("preserves backward-compatible CRUD, ownership lookup, and SSE streaming", () => {
    const { service } = createTestHarness();
    const tenantId = "tenant-crud";
    const actorId = "actor-crud";

    const created = service.create({
      tenantId,
      actorId,
      idempotencyKey: "idem-crud-1",
      input: {
        projectId: "storefront",
        targetProvider: "cloudflare-pages",
        region: "iad",
        artifactDigest: "sha256:aabbccddeeff0011",
      },
    });

    expect(service.getById(tenantId, created.row.id)?.id).toBe(created.row.id);
    expect(service.findOwnerTenantById(created.row.id)).toBe(tenantId);

    const updated = service.update({
      tenantId,
      actorId,
      id: created.row.id,
      input: {
        expectedVersion: 1,
        status: "rolled_back",
        region: "sjc",
      },
    });
    expect(updated?.version).toBe(2);
    expect(updated?.status).toBe("rolled_back");

    const sse = service.streamSse(tenantId, created.row.id);
    expect(sse).toContain("event: deployment.snapshot");
    expect(sse).toContain("rolled_back");

    expect(
      service.softDelete({
        tenantId,
        actorId,
        id: created.row.id,
      }),
    ).toBe(true);
    expect(service.getById(tenantId, created.row.id)).toBeNull();
  });
});
