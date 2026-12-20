import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  signStripeWebhookPayload,
  verifyStripeWebhookSignature,
} from "./auth_rbac_stripe_scaffold_adapter";
import {
  AuthRbacStripeScaffoldService,
  OptimisticLockError,
  ScaffoldPackNotFoundError,
} from "./auth_rbac_stripe_scaffold_service";

function createTestService() {
  const db = createProdSqliteDb(":memory:");
  let clock = 1_760_000_000_000;
  const service = new AuthRbacStripeScaffoldService(db, () => {
    clock += 5;
    return clock;
  });
  return { service };
}

describe("R36-F50 AuthRbacStripeScaffoldService", () => {
  it("supports full CRUD lifecycle with soft delete", () => {
    const { service } = createTestService();

    const created = service.createPack("tenant-a", "user-1", {
      name: "Core SaaS Starter",
      authProvider: "better-auth",
      rbacRoles: ["owner", "admin", "editor", "viewer"],
    });
    expect(created.replayed).toBe(false);
    expect(created.record.version).toBe(1);
    expect(created.record.status).toBe("active");

    const fetched = service.getPack("tenant-a", created.record.id);
    expect(fetched?.name).toBe("Core SaaS Starter");
    expect(service.listPacks("tenant-a")).toHaveLength(1);

    const updated = service.updatePack(
      "tenant-a",
      "user-1",
      created.record.id,
      {
        name: "Core SaaS Starter v2",
        authProvider: "supabase-auth",
        status: "paused",
        expectedVersion: 1,
      },
    );
    expect(updated.version).toBe(2);
    expect(updated.name).toBe("Core SaaS Starter v2");
    expect(updated.payload.authProvider).toBe("supabase-auth");
    expect(updated.status).toBe("paused");

    const deleted = service.softDeletePack(
      "tenant-a",
      "user-1",
      created.record.id,
    );
    expect(deleted.id).toBe(created.record.id);
    expect(service.getPack("tenant-a", created.record.id)).toBeNull();
    expect(service.listPacks("tenant-a")).toHaveLength(0);
  });

  it("enforces strict tenant isolation across packs and runs", () => {
    const { service } = createTestService();

    const packA = service.createPack("tenant-a", "user-a", {
      name: "Tenant A Pack",
    });
    const packB = service.createPack("tenant-b", "user-b", {
      name: "Tenant B Pack",
    });

    expect(service.getPack("tenant-b", packA.record.id)).toBeNull();
    expect(service.listPacks("tenant-a").map((p) => p.id)).toEqual([
      packA.record.id,
    ]);
    expect(service.listPacks("tenant-b").map((p) => p.id)).toEqual([
      packB.record.id,
    ]);

    service.generateScaffold("tenant-a", "user-a", {
      packId: packA.record.id,
      appName: "AcmeWeb",
    });

    expect(service.listRuns("tenant-a", packA.record.id)).toHaveLength(1);
    expect(service.listRuns("tenant-b", packA.record.id)).toHaveLength(0);
  });

  it("replays idempotent createPack requests without duplicating records", () => {
    const { service } = createTestService();

    const first = service.createPack(
      "tenant-a",
      "user-1",
      { name: "Idempotent Pack" },
      "idem-create-001",
    );
    const second = service.createPack(
      "tenant-a",
      "user-1",
      { name: "Idempotent Pack" },
      "idem-create-001",
    );

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(service.listPacks("tenant-a")).toHaveLength(1);
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const { service } = createTestService();

    const created = service.createPack("tenant-a", "user-1", {
      name: "Versioned Pack",
    });
    service.updatePack("tenant-a", "user-1", created.record.id, {
      name: "Updated Once",
      expectedVersion: 1,
    });

    expect(() =>
      service.updatePack("tenant-a", "user-1", created.record.id, {
        name: "Stale Write",
        expectedVersion: 1,
      }),
    ).toThrow(OptimisticLockError);
  });

  it("generates OWASP-hardened scaffold files within the 30s SLO and persists run", () => {
    const { service } = createTestService();

    const pack = service.createPack("tenant-a", "user-1", {
      name: "Production Auth Pack",
      authProvider: "better-auth",
      enableLocalStripeCliMock: true,
    });

    const result = service.generateScaffold("tenant-a", "user-1", {
      packId: pack.record.id,
      appName: "LaunchPad",
      stripeWebhookSecret: "whsec_unit_test_secret_123456",
      simulateWebhookEvent: "invoice.paid",
    });

    expect(result.replayed).toBe(false);
    expect(result.sloMet).toBe(true);
    expect(result.run.latencyMs).toBeLessThan(30_000);
    expect(result.files.map((f) => f.path)).toEqual([
      "auth.config.ts",
      "rbac.policy.ts",
      "stripe.billing.ts",
      "stripe.webhook.ts",
      "security.headers.ts",
    ]);
    expect(result.owaspChecks).toHaveLength(5);
    expect(result.owaspChecks.every((check) => check.passed)).toBe(true);
    expect(result.run.owaspChecksPassed).toBe(5);
    expect(result.run.webhookVerified).toBe(1);
    expect(result.webhookSimulation?.verified).toBe(true);
    expect(result.webhookSimulation?.eventType).toBe("invoice.paid");
    expect(result.run.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("replays idempotent generateScaffold requests without appending duplicate runs", () => {
    const { service } = createTestService();
    const pack = service.createPack("tenant-a", "user-1", {
      name: "Replay Pack",
    });

    const first = service.generateScaffold(
      "tenant-a",
      "user-1",
      { packId: pack.record.id, appName: "ReplayApp" },
      "idem-gen-001",
    );
    const second = service.generateScaffold(
      "tenant-a",
      "user-1",
      { packId: pack.record.id, appName: "ReplayApp" },
      "idem-gen-001",
    );

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.run.id).toBe(first.run.id);
    expect(service.listRuns("tenant-a", pack.record.id)).toHaveLength(1);
  });

  it("verifies valid Stripe HMAC-SHA256 webhook signatures and rejects tampered payloads or headers", () => {
    const secret = "whsec_real_crypto_verification_key";
    const payload = JSON.stringify({
      id: "evt_123",
      type: "checkout.session.completed",
    });
    const ts = 1_760_000_000;

    const validHeader = signStripeWebhookPayload(payload, secret, ts);
    expect(verifyStripeWebhookSignature(payload, validHeader, secret)).toBe(
      true,
    );

    const tamperedPayload = JSON.stringify({
      id: "evt_123",
      type: "invoice.paid",
    });
    expect(
      verifyStripeWebhookSignature(tamperedPayload, validHeader, secret),
    ).toBe(false);

    const wrongSecretHeader = signStripeWebhookPayload(
      payload,
      "whsec_wrong_secret_value",
      ts,
    );
    expect(
      verifyStripeWebhookSignature(payload, wrongSecretHeader, secret),
    ).toBe(false);

    expect(
      verifyStripeWebhookSignature(payload, `t=${ts},v1=deadbeef`, secret),
    ).toBe(false);
    expect(
      verifyStripeWebhookSignature(payload, "malformed-header", secret),
    ).toBe(false);
  });

  it("throws ScaffoldPackNotFoundError (404) for missing packs on update, delete, and generate", () => {
    const { service } = createTestService();

    expect(() =>
      service.updatePack("tenant-a", "user-1", "missing-id", {
        name: "Nope",
        expectedVersion: 1,
      }),
    ).toThrow(ScaffoldPackNotFoundError);

    expect(() =>
      service.softDeletePack("tenant-a", "user-1", "missing-id"),
    ).toThrow(ScaffoldPackNotFoundError);

    expect(() =>
      service.generateScaffold("tenant-a", "user-1", {
        packId: "missing-id",
        appName: "GhostApp",
      }),
    ).toThrow(ScaffoldPackNotFoundError);
  });
});
