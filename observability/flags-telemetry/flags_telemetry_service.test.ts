import { beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { FlagsTelemetryNotFoundError } from "./flags_telemetry_contracts";
import { FlagsTelemetryService } from "./flags_telemetry_service";

describe("FlagsTelemetryService (R36-F71)", () => {
  let db: ProdDb;
  let service: FlagsTelemetryService;
  let now: number;

  beforeEach(() => {
    now = 1_760_000_000_000;
    db = createProdSqliteDb(":memory:");
    service = new FlagsTelemetryService(db, () => now);
  });

  it("handles full CRUD, idempotency, optimistic locking, and tenant isolation", () => {
    const created = service.createConfig(
      "tenant_a",
      "actor_1",
      {
        name: "Prod Telemetry",
        appId: "app-storefront",
        sdkTarget: "both",
        r16FlagSdkKey: "r16_live_secret_12345",
        r07TelemetryEndpoint: "https://telemetry.example.com/beacon",
        privacyFirstBeacons: true,
        defaultFlags: { darkMode: true },
      },
      "idem-f71-1",
    );
    expect(created.replayed).toBe(false);
    expect(created.record.version).toBe(1);
    expect(created.record.payload.r16FlagSdkKeyPresent).toBe(true);
    expect(created.record.payload.r16FlagSdkKeyHash).toHaveLength(64);

    // Idempotent replay
    const replayed = service.createConfig(
      "tenant_a",
      "actor_1",
      { name: "Different Name" },
      "idem-f71-1",
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.record.id).toBe(created.record.id);

    // Tenant isolation
    expect(service.getConfig("tenant_b", created.record.id)).toBeNull();
    expect(service.listConfigs("tenant_b")).toHaveLength(0);

    // Optimistic locking
    const updated = service.updateConfig(
      "tenant_a",
      "actor_1",
      created.record.id,
      {
        name: "Prod Telemetry v2",
        expectedVersion: 1,
      },
    );
    expect(updated.version).toBe(2);
    expect(updated.payload.name).toBe("Prod Telemetry v2");

    expect(() =>
      service.updateConfig("tenant_a", "actor_1", created.record.id, {
        name: "Stale Update",
        expectedVersion: 1,
      }),
    ).toThrow(OptimisticLockError);

    expect(service.deleteConfig("tenant_a", "actor_1", created.record.id)).toBe(
      true,
    );
    expect(service.getConfig("tenant_a", created.record.id)).toBeNull();
  });

  it("auto-wires live R16 + R07 SDKs with privacy-first beacons and records immutable ledger", () => {
    const { record } = service.createConfig("tenant_a", "actor_1", {
      name: "Live Wired",
      appId: "billing-app",
      sdkTarget: "both",
      r16FlagSdkKey: "r16_key_999",
      r07TelemetryEndpoint: "https://r07.example.com/v1/beacons",
      privacyFirstBeacons: true,
    });

    const result = service.injectTelemetry("tenant_a", "actor_1", record.id, {
      entryFiles: [
        {
          path: "src/main.tsx",
          content: "export function App() { return null; }",
        },
        { path: "src/routes.tsx", content: "export const routes = [];" },
      ],
    });

    expect(result.noopFallback).toBe(false);
    expect(result.degradedFallback).toBe(false);
    expect(result.filesInstrumented).toBe(2);
    expect(result.privacyBeaconsEnabled).toBe(true);
    expect(result.artifacts[0].instrumentedContent).toContain(
      "@r16/feature-flags-sdk",
    );
    expect(result.artifacts[0].instrumentedContent).toContain(
      "@r07/privacy-telemetry-sdk",
    );
    expect(result.injection.injectionSha256).toHaveLength(64);

    const history = service.listInjections("tenant_a", record.id);
    expect(history).toHaveLength(1);
    expect(history[0].filesInstrumented).toBe(2);
    expect(history[0].noopFallback).toBe(0);
  });

  it("falls back to graceful no-op stub when SDK key or endpoint is missing, and trips circuit breaker on repeated outages", () => {
    const { record } = service.createConfig("tenant_a", "actor_1", {
      name: "Missing Key App",
      sdkTarget: "both",
    });

    const missingKeyRes = service.injectTelemetry(
      "tenant_a",
      "actor_1",
      record.id,
      {
        entryFiles: [{ path: "src/index.ts", content: "export const x = 1;" }],
      },
    );
    expect(missingKeyRes.noopFallback).toBe(true);
    expect(missingKeyRes.artifacts[0].noopStubInjected).toBe(true);
    expect(missingKeyRes.artifacts[0].instrumentedContent).toContain(
      "noop-stub",
    );

    // Trip circuit breaker (5 failures within 30s)
    const { record: liveCfg } = service.createConfig("tenant_a", "actor_1", {
      name: "Outage App",
      sdkTarget: "both",
      r16FlagSdkKey: "r16_valid",
      r07TelemetryEndpoint: "https://r07.example.com/beacons",
    });
    for (let i = 0; i < 5; i += 1) {
      service.injectTelemetry("tenant_a", "actor_1", liveCfg.id, {
        entryFiles: [{ path: "src/a.ts", content: "export const a = 1;" }],
        simulateProviderOutage: true,
      });
    }
    const breakerOpenRes = service.injectTelemetry(
      "tenant_a",
      "actor_1",
      liveCfg.id,
      {
        entryFiles: [{ path: "src/a.ts", content: "export const a = 1;" }],
        simulateProviderOutage: false,
      },
    );
    expect(breakerOpenRes.degradedFallback).toBe(true);
    expect(breakerOpenRes.noopFallback).toBe(true);

    expect(() =>
      service.injectTelemetry("tenant_a", "actor_1", "missing_id", {
        entryFiles: [{ path: "src/a.ts", content: "export const a = 1;" }],
      }),
    ).toThrow(FlagsTelemetryNotFoundError);
  });
});
