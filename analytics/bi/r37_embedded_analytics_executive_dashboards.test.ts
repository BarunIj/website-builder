import { beforeEach, describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import { CLOUD_EVENT_TYPE } from "./r37_embedded_analytics_executive_dashboards_schema";
import {
  OptimisticLockError,
  R37EmbeddedAnalyticsService,
} from "./r37_embedded_analytics_executive_dashboards_service";

describe("R36-F23 R37 Embedded Analytics & Executive Dashboards", () => {
  let service: R37EmbeddedAnalyticsService;

  beforeEach(() => {
    const db = createProdSqliteDb(":memory:");
    service = new R37EmbeddedAnalyticsService({ db });
  });

  it("supports schedule CRUD and idempotency deduplication", () => {
    const created = service.createSchedule({
      tenantId: "tenant-a",
      actorId: "user-1",
      idempotencyKey: "idem-sched-1",
      input: {
        dashboardId: "dash-exec-1",
        title: "Executive Revenue Weekly",
        cronExpression: "0 9 * * 1",
        timezone: "UTC",
        rlsFilters: { region: "NA" },
        widgets: [{ id: "w-1", metric: "mrr", aggregation: "sum" }],
        ttlSeconds: 900,
      },
    });

    expect(created.deduplicated).toBe(false);
    expect(created.row.status).toBe("active");
    expect(created.row.version).toBe(1);
    expect(created.event.type).toBe(CLOUD_EVENT_TYPE);

    const replay = service.createSchedule({
      tenantId: "tenant-a",
      actorId: "user-1",
      idempotencyKey: "idem-sched-1",
      input: {
        dashboardId: "dash-exec-1",
        title: "Executive Revenue Weekly",
        cronExpression: "0 9 * * 1",
        rlsFilters: { region: "NA" },
        widgets: [{ id: "w-1", metric: "mrr", aggregation: "sum" }],
      },
    });

    expect(replay.deduplicated).toBe(true);
    expect(replay.row.id).toBe(created.row.id);

    const fetched = service.getSchedule("tenant-a", created.row.id);
    expect(fetched?.id).toBe(created.row.id);

    const list = service.listSchedules("tenant-a");
    expect(list).toHaveLength(1);

    const updated = service.updateSchedule({
      tenantId: "tenant-a",
      actorId: "user-1",
      id: created.row.id,
      input: {
        expectedVersion: 1,
        status: "paused",
        cronExpression: "0 10 * * 1",
      },
    });
    expect(updated?.status).toBe("paused");
    expect(updated?.version).toBe(2);

    const deleted = service.softDeleteSchedule({
      tenantId: "tenant-a",
      actorId: "user-1",
      id: created.row.id,
    });
    expect(deleted.deleted).toBe(true);
    expect(service.getSchedule("tenant-a", created.row.id)).toBeNull();
  });

  it("mints and verifies real RS256 embed JWT tokens", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const minted = service.mintEmbedToken({
      tenantId: "tenant-a",
      actorId: "user-1",
      nowSec,
      input: {
        dashboardId: "dash-exec-1",
        subject: "viewer@acme.example",
        rlsFilters: { country: "US", tier: "enterprise" },
        ttlSeconds: 600,
      },
    });

    const parts = minted.token.split(".");
    expect(parts).toHaveLength(3);
    expect(minted.jti.startsWith("jti_")).toBe(true);
    expect(minted.expiresAtMs).toBe((nowSec + 600) * 1000);

    const verified = service.verifyEmbedToken({
      token: minted.token,
      expectedTenantId: "tenant-a",
      nowSec: nowSec + 30,
    });

    expect(verified.valid).toBe(true);
    if (verified.valid) {
      expect(verified.payload.tenantId).toBe("tenant-a");
      expect(verified.payload.dashboardId).toBe("dash-exec-1");
      expect(verified.payload.rlsFilters).toEqual({
        country: "US",
        tier: "enterprise",
      });
      expect(verified.row.jti).toBe(minted.jti);
    }

    const tokens = service.listEmbedTokens("tenant-a", "dash-exec-1");
    expect(tokens).toHaveLength(1);
  });

  it("rejects tampered JWT payloads and signatures", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const minted = service.mintEmbedToken({
      tenantId: "tenant-a",
      actorId: "user-1",
      nowSec,
      input: {
        dashboardId: "dash-exec-1",
        subject: "viewer@acme.example",
        rlsFilters: { country: "US" },
      },
    });

    const [headerB64, payloadB64, sigB64] = minted.token.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")),
        rlsFilters: { country: "ALL" },
      }),
      "utf8",
    ).toString("base64url");

    const tamperedToken = `${headerB64}.${tamperedPayload}.${sigB64}`;
    const result = service.verifyEmbedToken({
      token: tamperedToken,
      expectedTenantId: "tenant-a",
      nowSec: nowSec + 10,
    });

    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.reason).toBe("INVALID_SIGNATURE");
    }
  });

  it("rejects revoked JTI tokens", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const minted = service.mintEmbedToken({
      tenantId: "tenant-a",
      actorId: "user-1",
      nowSec,
      input: {
        dashboardId: "dash-exec-1",
        subject: "viewer@acme.example",
      },
    });

    const revoked = service.revokeEmbedToken(
      "tenant-a",
      minted.jti,
      (nowSec + 5) * 1000,
    );
    expect(revoked).toBe(true);

    const verified = service.verifyEmbedToken({
      token: minted.token,
      expectedTenantId: "tenant-a",
      nowSec: nowSec + 10,
    });

    expect(verified.valid).toBe(false);
    if (!verified.valid) {
      expect(verified.reason).toBe("TOKEN_REVOKED");
    }
  });

  it("enforces cross-tenant isolation on JWT verification and schedules", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const created = service.createSchedule({
      tenantId: "tenant-a",
      actorId: "user-1",
      idempotencyKey: "idem-cross-tenant",
      input: {
        dashboardId: "dash-secret",
        title: "Tenant A Only",
        cronExpression: "0 8 * * *",
        widgets: [{ id: "w-1", metric: "revenue", aggregation: "sum" }],
      },
    });

    expect(service.getSchedule("tenant-b", created.row.id)).toBeNull();
    expect(service.listSchedules("tenant-b")).toHaveLength(0);

    const minted = service.mintEmbedToken({
      tenantId: "tenant-a",
      actorId: "user-1",
      nowSec,
      input: {
        dashboardId: "dash-secret",
        subject: "viewer@tenant-a.example",
        rlsFilters: { org: "tenant-a" },
      },
    });

    const crossTenantVerify = service.verifyEmbedToken({
      token: minted.token,
      expectedTenantId: "tenant-b",
      nowSec: nowSec + 10,
    });

    expect(crossTenantVerify.valid).toBe(false);
    if (!crossTenantVerify.valid) {
      expect(crossTenantVerify.reason).toBe("TENANT_MISMATCH");
    }
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const created = service.createSchedule({
      tenantId: "tenant-a",
      actorId: "user-1",
      idempotencyKey: "idem-lock",
      input: {
        dashboardId: "dash-exec-1",
        title: "Lock Test",
        cronExpression: "0 9 * * *",
        widgets: [{ id: "w-1", metric: "dau", aggregation: "count" }],
      },
    });

    const updated = service.updateSchedule({
      tenantId: "tenant-a",
      actorId: "user-1",
      id: created.row.id,
      input: {
        expectedVersion: 1,
        status: "paused",
      },
    });
    expect(updated?.version).toBe(2);

    expect(() =>
      service.updateSchedule({
        tenantId: "tenant-a",
        actorId: "user-1",
        id: created.row.id,
        input: {
          expectedVersion: 1,
          status: "active",
        },
      }),
    ).toThrow(OptimisticLockError);
  });

  it("formats SSE stream with CloudEvent envelopes", () => {
    const created = service.createSchedule({
      tenantId: "tenant-a",
      actorId: "user-1",
      idempotencyKey: "idem-sse",
      input: {
        dashboardId: "dash-sse-1",
        title: "SSE Dashboard",
        cronExpression: "*/15 * * * *",
        widgets: [{ id: "w-1", metric: "latency_ms", aggregation: "p95" }],
      },
    });

    const sse = service.streamSse("tenant-a", created.row.id);
    expect(sse).toContain(`event: ${CLOUD_EVENT_TYPE}`);
    expect(sse).toContain('"specversion":"1.0"');
    expect(sse).toContain(created.row.id);
    expect(sse.endsWith("\n\n")).toBe(true);
  });
});
