import { beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
  type ProdDb,
} from "../../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../../src/server/prod/runtime_primitives";
import {
  buildStandaloneBootstrapPayload,
  evaluateCoreWebVitalsBudget,
  evaluateWcag22AA,
  generateRouteManifest,
} from "./standalone_web_application_adapter";
import {
  F38_CLOUD_EVENT_TYPE,
  F38_CONTRACT,
  F38_FEATURE_ID,
} from "./standalone_web_application_schema";
import { StandaloneWebAppService } from "./standalone_web_application_service";

describe("R36-F38 Standalone Web Application", () => {
  let db: ProdDb;
  let breaker: TenantCircuitBreaker;
  let service: StandaloneWebAppService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    breaker = new TenantCircuitBreaker(5, 30_000, 30_000);
    service = new StandaloneWebAppService({ db, circuitBreaker: breaker });
  });

  it("supports full session CRUD and emits CloudEvent with expected metadata", () => {
    const created = service.createSession(
      "tenant_alpha",
      "actor_1",
      "idem-f38-crud",
      {
        userId: "user_1",
        activeRoute: "/studio",
        theme: "dark",
        commandPaletteEnabled: true,
        onboardingStep: 2,
        ssoProvider: "oidc",
      },
    );

    expect(created.deduplicated).toBe(false);
    expect(created.row.status).toBe("active");
    expect(created.row.version).toBe(1);
    expect(created.event.type).toBe(F38_CLOUD_EVENT_TYPE);
    expect(created.event.subject).toBe(created.row.id);
    expect(created.event.data).toMatchObject({
      featureId: F38_FEATURE_ID,
      contract: F38_CONTRACT,
      userId: "user_1",
      activeRoute: "/studio",
    });

    const listed = service.listSessions("tenant_alpha");
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(created.row.id);

    const fetched = service.getSession("tenant_alpha", created.row.id);
    expect(fetched?.id).toBe(created.row.id);

    const updated = service.updateSession(
      "tenant_alpha",
      "actor_1",
      created.row.id,
      {
        expectedVersion: 1,
        status: "paused",
        activeRoute: "/studio/deploy",
        onboardingStep: 4,
      },
    );
    expect(updated?.version).toBe(2);
    expect(updated?.status).toBe("paused");
    const updatedPayload = JSON.parse(updated!.payloadJson) as Record<
      string,
      unknown
    >;
    expect(updatedPayload.activeRoute).toBe("/studio/deploy");
    expect(updatedPayload.onboardingStep).toBe(4);

    const deleted = service.softDeleteSession(
      "tenant_alpha",
      "actor_1",
      created.row.id,
    );
    expect(deleted).toEqual({ deleted: true, actorId: "actor_1" });
    expect(service.getSession("tenant_alpha", created.row.id)).toBeNull();
    expect(service.listSessions("tenant_alpha")).toHaveLength(0);
  });

  it("deduplicates session creation by tenantId and idempotencyKey", () => {
    const first = service.createSession(
      "tenant_alpha",
      "actor_1",
      "idem-f38-dup",
      {
        userId: "user_dup",
      },
    );
    const second = service.createSession(
      "tenant_alpha",
      "actor_1",
      "idem-f38-dup",
      {
        userId: "user_dup",
        theme: "light",
      },
    );

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.row.id).toBe(first.row.id);
    expect(service.listSessions("tenant_alpha")).toHaveLength(1);
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const created = service.createSession(
      "tenant_alpha",
      "actor_1",
      "idem-f38-lock",
      {
        userId: "user_lock",
      },
    );

    const updated = service.updateSession(
      "tenant_alpha",
      "actor_1",
      created.row.id,
      {
        expectedVersion: 1,
        status: "paused",
      },
    );
    expect(updated?.version).toBe(2);

    expect(() =>
      service.updateSession("tenant_alpha", "actor_1", created.row.id, {
        expectedVersion: 1,
        status: "archived",
      }),
    ).toThrow(OptimisticLockError);
  });

  it("generates a complete standalone route manifest", () => {
    const routes = generateRouteManifest();
    expect(routes.map((r) => r.path)).toEqual([
      "/projects",
      "/studio/:id",
      "/studio/:id/db",
      "/studio/:id/deploy",
      "/settings",
    ]);
    expect(routes.every((r) => r.requiresAuth && r.lazyChunk.length > 0)).toBe(
      true,
    );
  });

  it("evaluates Core Web Vitals budgets and WCAG 2.2 AA compliance accurately", () => {
    const goodVitals = evaluateCoreWebVitalsBudget({
      lcpMs: 950,
      cls: 0.02,
      inpMs: 70,
    });
    expect(goodVitals.withinBudget).toBe(true);
    expect(goodVitals.violations).toHaveLength(0);

    const badVitals = evaluateCoreWebVitalsBudget({
      lcpMs: 1200,
      cls: 0.05,
      inpMs: 100,
    });
    expect(badVitals.withinBudget).toBe(false);
    expect(badVitals.violations).toHaveLength(3);

    const goodWcag = evaluateWcag22AA({
      contrastRatio: 7.0,
      keyboardNavigable: true,
      ariaLandmarksPresent: true,
      focusIndicatorVisible: true,
      reducedMotionSupported: true,
    });
    expect(goodWcag.compliant).toBe(true);

    const badWcag = evaluateWcag22AA({
      contrastRatio: 3.1,
      keyboardNavigable: false,
      ariaLandmarksPresent: true,
      focusIndicatorVisible: false,
      reducedMotionSupported: true,
    });
    expect(badWcag.compliant).toBe(false);
    expect(badWcag.violations.length).toBeGreaterThanOrEqual(3);
  });

  it("computes deterministic SHA-256 checksum/ETag and respects degraded mode", () => {
    const p1 = buildStandaloneBootstrapPayload({
      sessionId: "sess_1",
      featureFlags: { commandPalette: true, standaloneShell: true },
    });
    const p2 = buildStandaloneBootstrapPayload({
      sessionId: "sess_1",
      featureFlags: { standaloneShell: true, commandPalette: true },
    });

    expect(p1.checksumSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(p1.checksumSha256).toBe(p2.checksumSha256);
    expect(p1.etag).toBe(`"${p1.checksumSha256.slice(0, 32)}"`);

    const created = service.createSession(
      "tenant_alpha",
      "actor_1",
      "idem-f38-boot",
      {
        userId: "user_boot",
      },
    );
    const bootOk = service.bootstrap("tenant_alpha", "actor_1", {
      sessionId: created.row.id,
      featureFlags: { darkMode: true },
    });
    expect(bootOk.standaloneMode).toBe(true);
    expect(bootOk.degraded).toBe(false);
    expect(bootOk.wcagCompliant).toBe(true);
    expect(bootOk.webVitalsBudget.withinBudget).toBe(true);
    expect(bootOk.routes).toHaveLength(5);
    expect(bootOk.checksumSha256).toMatch(/^[a-f0-9]{64}$/);

    // Trip circuit breaker for tenant_alpha and verify degraded mode
    for (let i = 0; i < 5; i++) {
      breaker.recordFailure("tenant_alpha");
    }
    const bootDegraded = service.bootstrap("tenant_alpha", "actor_1", {
      sessionId: created.row.id,
      featureFlags: { darkMode: true },
    });
    expect(bootDegraded.degraded).toBe(true);
    expect(bootDegraded.checksumSha256).not.toBe(bootOk.checksumSha256);
  });

  it("enforces strict cross-tenant isolation", () => {
    const created = service.createSession(
      "tenant_alpha",
      "actor_1",
      "idem-f38-iso",
      {
        userId: "user_iso",
      },
    );

    expect(service.getSession("tenant_beta", created.row.id)).toBeNull();
    expect(service.listSessions("tenant_beta")).toHaveLength(0);
    expect(
      service.updateSession("tenant_beta", "actor_2", created.row.id, {
        expectedVersion: 1,
        status: "archived",
      }),
    ).toBeNull();
    expect(
      service.softDeleteSession("tenant_beta", "actor_2", created.row.id)
        .deleted,
    ).toBe(false);

    // Tenant alpha's session remains intact
    expect(service.getSession("tenant_alpha", created.row.id)).not.toBeNull();
    // Bootstrap with another tenant's sessionId degrades safely
    const betaBoot = service.bootstrap("tenant_beta", "actor_2", {
      sessionId: created.row.id,
    });
    expect(betaBoot.degraded).toBe(true);
  });
});
