import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  OptimisticLockError,
  PlaywrightConsoleGuardService,
  PlaywrightGuardNotFoundError,
} from "./playwright_console_guard_service";

function createTestHarness(startMs = 1_700_000_000_000) {
  let clock = startMs;
  const db = createProdSqliteDb(":memory:");
  const service = new PlaywrightConsoleGuardService(db, () => clock);
  return {
    service,
    advanceClock(ms: number) {
      clock += ms;
    },
  };
}

describe("PlaywrightConsoleGuardService (R36-F59)", () => {
  it("supports CRUD lifecycle and idempotency replay", () => {
    const { service } = createTestHarness();

    const { record: created, replayed: firstReplayed } = service.createGuard(
      "tenant-a",
      "user-1",
      {
        name: "Checkout Smoke Guard",
        defaultMode: "changed_route_smoke",
        isolatedTestDbUrl: "sqlite://:memory:?isolated=true",
        failOnConsoleError: true,
        failOnNetwork5xx: true,
        timeoutMs: 20_000,
      },
      "idem-checkout-guard-1",
    );

    expect(firstReplayed).toBe(false);
    expect(created.id).toBeTruthy();
    expect(created.version).toBe(1);
    expect(created.status).toBe("active");
    expect(created.payload.name).toBe("Checkout Smoke Guard");

    const { record: replayedRecord, replayed } = service.createGuard(
      "tenant-a",
      "user-1",
      {
        name: "Different Name Should Not Overwrite",
        defaultMode: "full_suite",
      },
      "idem-checkout-guard-1",
    );
    expect(replayed).toBe(true);
    expect(replayedRecord.id).toBe(created.id);
    expect(replayedRecord.payload.name).toBe("Checkout Smoke Guard");

    const fetched = service.getGuard("tenant-a", created.id);
    expect(fetched?.id).toBe(created.id);

    const listed = service.listGuards("tenant-a");
    expect(listed).toHaveLength(1);

    const updated = service.updateGuard("tenant-a", "user-2", created.id, {
      expectedVersion: 1,
      name: "Checkout Guard v2",
      status: "paused",
      timeoutMs: 30_000,
    });
    expect(updated.version).toBe(2);
    expect(updated.status).toBe("paused");
    expect(updated.payload.name).toBe("Checkout Guard v2");
    expect(updated.payload.timeoutMs).toBe(30_000);
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const { service } = createTestHarness();
    const { record: created } = service.createGuard("tenant-a", "user-1", {
      name: "Versioned Guard",
    });

    service.updateGuard("tenant-a", "user-1", created.id, {
      expectedVersion: 1,
      name: "Updated Once",
    });

    expect(() =>
      service.updateGuard("tenant-a", "user-1", created.id, {
        expectedVersion: 1,
        name: "Stale Write",
      }),
    ).toThrow(OptimisticLockError);
  });

  it("enforces strict tenant isolation across reads, updates, runs, and deletes", () => {
    const { service } = createTestHarness();
    const { record: created } = service.createGuard("tenant-a", "user-1", {
      name: "Tenant A Guard",
    });

    expect(service.getGuard("tenant-b", created.id)).toBeNull();
    expect(service.listGuards("tenant-b")).toHaveLength(0);

    expect(() =>
      service.updateGuard("tenant-b", "user-b", created.id, {
        expectedVersion: 1,
        name: "Hijack",
      }),
    ).toThrow(PlaywrightGuardNotFoundError);

    expect(() =>
      service.executeGuardRun("tenant-b", "user-b", created.id, {
        scenarios: [
          {
            route: "/",
            actionLabel: "Click Home CTA",
            clickSelector: "[data-testid='cta']",
          },
        ],
      }),
    ).toThrow(PlaywrightGuardNotFoundError);

    expect(() => service.deleteGuard("tenant-b", "user-b", created.id)).toThrow(
      PlaywrightGuardNotFoundError,
    );
  });

  it("passes clean E2E click flows and ignores non-fatal log/warn console events", () => {
    const { service } = createTestHarness();
    const { record: guard } = service.createGuard("tenant-a", "user-1", {
      name: "Clean Flow Guard",
    });

    const result = service.executeGuardRun("tenant-a", "user-1", guard.id, {
      mode: "full_suite",
      scenarios: [
        {
          route: "/pricing",
          actionLabel: "Select Pro Plan",
          clickSelector: "[data-testid='plan-pro']",
          consoleEvents: [
            { level: "log", message: "Plan selected" },
            { level: "warn", message: "Deprecated analytics flag" },
          ],
          networkResponses: [{ url: "/api/plans", status: 200 }],
        },
        {
          route: "/checkout",
          actionLabel: "Open Summary",
          clickSelector: "#summary-btn",
          networkResponses: [{ url: "/api/cart", status: 201 }],
        },
      ],
    });

    expect(result.passed).toBe(true);
    expect(result.routesTested).toBe(2);
    expect(result.consoleErrorsCaught).toBe(0);
    expect(result.network5xxCaught).toBe(0);
    expect(result.fixHints).toHaveLength(0);
    expect(result.runSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("traps console error and pageerror events and fails with actionable fix hints", () => {
    const { service } = createTestHarness();
    const { record: guard } = service.createGuard("tenant-a", "user-1", {
      name: "Console Trap Guard",
      failOnConsoleError: true,
    });

    const result = service.executeGuardRun("tenant-a", "user-1", guard.id, {
      scenarios: [
        {
          route: "/dashboard",
          actionLabel: "Click Export CSV",
          clickSelector: "#export-csv",
          consoleEvents: [
            {
              level: "error",
              message:
                "TypeError: Cannot read properties of undefined (reading 'rows')",
            },
            {
              level: "pageerror",
              message: "Hydration mismatch detected on table footer",
            },
          ],
        },
      ],
    });

    expect(result.passed).toBe(false);
    expect(result.consoleErrorsCaught).toBe(2);
    expect(result.network5xxCaught).toBe(0);
    expect(result.fixHints).toHaveLength(2);
    expect(result.fixHints[0].kind).toBe("console_error");
    expect(result.fixHints[0].suggestion.toLowerCase()).toContain(
      "null/undefined",
    );
    expect(result.fixHints[1].kind).toBe("pageerror");
    expect(result.fixHints[1].suggestion.toLowerCase()).toContain("ssr");
  });

  it("traps network 5xx responses and fails with server fix hints", () => {
    const { service } = createTestHarness();
    const { record: guard } = service.createGuard("tenant-a", "user-1", {
      name: "Network 5xx Guard",
      failOnNetwork5xx: true,
    });

    const result = service.executeGuardRun("tenant-a", "user-1", guard.id, {
      scenarios: [
        {
          route: "/billing",
          actionLabel: "Submit Invoice Payment",
          clickSelector: "[data-testid='pay-now']",
          networkResponses: [
            { url: "/api/billing/status", status: 200 },
            { url: "/api/billing/charge", status: 502 },
            { url: "/api/billing/receipt", status: 500 },
          ],
        },
      ],
    });

    expect(result.passed).toBe(false);
    expect(result.consoleErrorsCaught).toBe(0);
    expect(result.network5xxCaught).toBe(2);
    expect(result.fixHints).toHaveLength(2);
    expect(result.fixHints[0].kind).toBe("network_5xx");
    expect(result.fixHints[0].detail).toContain("502");
    expect(result.fixHints[1].detail).toContain("500");
  });

  it("scopes scenarios to changedRoutes in changed_route_smoke mode with fallback", () => {
    const { service } = createTestHarness();
    const { record: guard } = service.createGuard("tenant-a", "user-1", {
      name: "Scoped Smoke Guard",
      defaultMode: "changed_route_smoke",
    });

    const scoped = service.executeGuardRun("tenant-a", "user-1", guard.id, {
      changedRoutes: ["/settings"],
      scenarios: [
        {
          route: "/settings",
          actionLabel: "Save Profile",
          clickSelector: "#save-profile",
        },
        {
          route: "/broken-unrelated",
          actionLabel: "Click Unrelated",
          clickSelector: "#unrelated",
          consoleEvents: [{ level: "error", message: "Boom" }],
        },
      ],
    });

    expect(scoped.mode).toBe("changed_route_smoke");
    expect(scoped.routesTested).toBe(1);
    expect(scoped.executedRoutes).toEqual(["/settings"]);
    expect(scoped.passed).toBe(true);

    const fallback = service.executeGuardRun("tenant-a", "user-1", guard.id, {
      changedRoutes: ["/non-matching-route"],
      scenarios: [
        {
          route: "/settings",
          actionLabel: "Save Profile",
          clickSelector: "#save-profile",
        },
        {
          route: "/help",
          actionLabel: "Open FAQ",
          clickSelector: "#faq",
        },
      ],
    });
    expect(fallback.routesTested).toBe(2);
    expect(fallback.executedRoutes).toEqual(["/settings", "/help"]);
  });

  it("lists persisted run ledger entries and supports soft delete", () => {
    const { service, advanceClock } = createTestHarness();
    const { record: guard } = service.createGuard("tenant-a", "user-1", {
      name: "Ledger Guard",
    });

    const run1 = service.executeGuardRun("tenant-a", "user-1", guard.id, {
      scenarios: [
        { route: "/", actionLabel: "Load Home", clickSelector: "#hero-cta" },
      ],
    });
    advanceClock(1_000);
    const run2 = service.executeGuardRun("tenant-a", "user-1", guard.id, {
      scenarios: [
        {
          route: "/login",
          actionLabel: "Submit Login",
          clickSelector: "#login-btn",
          networkResponses: [{ url: "/api/auth/login", status: 503 }],
        },
      ],
    });

    const runs = service.listRuns("tenant-a", guard.id, 10);
    expect(runs).toHaveLength(2);
    const ids = runs.map((r) => r.id);
    expect(ids).toContain(run1.runId);
    expect(ids).toContain(run2.runId);

    const deleted = service.deleteGuard("tenant-a", "user-1", guard.id);
    expect(deleted).toBe(true);
    expect(service.getGuard("tenant-a", guard.id)).toBeNull();
    expect(() => service.listRuns("tenant-a", guard.id)).toThrow(
      PlaywrightGuardNotFoundError,
    );
  });
});
