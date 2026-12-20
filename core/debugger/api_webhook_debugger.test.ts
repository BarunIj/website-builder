import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  ApiWebhookDebuggerService,
  DebuggerNotFoundError,
  OptimisticLockError,
} from "./api_webhook_debugger_service";

describe("R36-F51 ApiWebhookDebuggerService", () => {
  it("supports CRUD, tenant isolation, idempotency replay, and optimistic lock 409", () => {
    const db = createProdSqliteDb(":memory:");
    const svc = new ApiWebhookDebuggerService(db);

    const { record, replayed } = svc.createDebugger(
      "tenant_a",
      "actor_1",
      {
        name: "Hono Edge Debugger",
        runtimeTarget: "hono",
        ringBufferSize: 100,
      },
      "idem-f51-1",
    );
    expect(replayed).toBe(false);
    expect(record.version).toBe(1);

    const replay = svc.createDebugger(
      "tenant_a",
      "actor_1",
      { name: "Duplicate Ignored" },
      "idem-f51-1",
    );
    expect(replay.replayed).toBe(true);
    expect(replay.record.id).toBe(record.id);

    expect(svc.getDebugger("tenant_b", record.id)).toBeNull();

    const updated = svc.updateDebugger("tenant_a", "actor_1", record.id, {
      ringBufferSize: 250,
      expectedVersion: 1,
    });
    expect(updated.version).toBe(2);
    expect(updated.payload.ringBufferSize).toBe(250);

    expect(() =>
      svc.updateDebugger("tenant_a", "actor_1", record.id, {
        ringBufferSize: 50,
        expectedVersion: 1,
      }),
    ).toThrow(OptimisticLockError);

    svc.softDeleteDebugger("tenant_a", "actor_1", record.id);
    expect(svc.getDebugger("tenant_a", record.id)).toBeNull();
  });

  it("masks secrets in headers & payloads, suggests R38 autofix on 500s, and meets <50ms SLO", () => {
    const db = createProdSqliteDb(":memory:");
    const svc = new ApiWebhookDebuggerService(db);

    const { record } = svc.createDebugger("tenant_a", "actor_1", {
      name: "Stripe Webhook Inspector",
      runtimeTarget: "edge-worker",
      inspectSloMs: 50,
    });

    const res = svc.ingestTrace("tenant_a", "actor_1", {
      debuggerId: record.id,
      method: "WEBHOOK",
      routePath: "/api/webhooks/stripe",
      statusCode: 500,
      headers: {
        Authorization: "Bearer super_secret_token_12345",
        "Stripe-Signature": "t=1700,v1=abcdef",
        "Content-Type": "application/json",
      },
      payloadText:
        '{"apiKey":"sk_live_1234567890abcdef","event":"invoice.paid"}',
      errorMessage: "TypeError: Cannot read properties of undefined",
    });

    expect(res.sloMet).toBe(true);
    expect(res.secretsMasked).toBeGreaterThanOrEqual(3);
    expect(res.maskedHeaders.Authorization).toBe("[REDACTED]");
    expect(res.maskedHeaders["Stripe-Signature"]).toBe("[REDACTED]");
    expect(res.maskedHeaders["Content-Type"]).toBe("application/json");
    expect(res.maskedPayload).not.toContain("sk_live_");
    expect(res.autofixSuggestion).toContain("R38-Autofix");
    expect(res.trace.traceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(svc.listTraces("tenant_a", record.id)).toHaveLength(1);
  });

  it("throws DebuggerNotFoundError for missing debugger", () => {
    const db = createProdSqliteDb(":memory:");
    const svc = new ApiWebhookDebuggerService(db);

    expect(() =>
      svc.ingestTrace("tenant_a", "actor_1", {
        debuggerId: "missing",
        method: "GET",
        routePath: "/api/health",
        statusCode: 200,
      }),
    ).toThrow(DebuggerNotFoundError);
  });
});
