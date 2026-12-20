import { beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  DEFAULT_ALLOWED_NATIVE_MODULES,
  ExpoMobileExportNotFoundError,
  ExpoMobileExportValidationError,
} from "./expo_mobile_export_contracts";
import { ExpoMobileExportService } from "./expo_mobile_export_service";

describe("ExpoMobileExportService (R36-F77)", () => {
  let db: ProdDb;
  let service: ExpoMobileExportService;
  let now: number;

  beforeEach(() => {
    now = 1_760_000_000_000;
    db = createProdSqliteDb(":memory:");
    service = new ExpoMobileExportService(db, () => now);
  });

  it("handles config creation with defaults, idempotent replay, list, and soft delete", () => {
    const created = service.createConfig(
      "tenant_a",
      "actor_1",
      {
        name: "Storefront Mobile",
        appSlug: "storefront-mobile",
      },
      "idem-f77-1",
    );

    expect(created.replayed).toBe(false);
    expect(created.record.version).toBe(1);
    expect(created.record.status).toBe("active");
    expect(created.record.payload.expoSdkVersion).toBe("52.0.0");
    expect(created.record.payload.platforms).toEqual(["ios", "android"]);
    expect(created.record.payload.allowedNativeModules).toEqual([
      ...DEFAULT_ALLOWED_NATIVE_MODULES,
    ]);
    expect(created.record.payload.qrPreviewHost).toBe("exp://127.0.0.1:8081");

    const replayed = service.createConfig(
      "tenant_a",
      "actor_1",
      {
        name: "Different Slug App",
        appSlug: "different-slug",
      },
      "idem-f77-1",
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.record.id).toBe(created.record.id);

    expect(service.listConfigs("tenant_a")).toHaveLength(1);
    expect(service.deleteConfig("tenant_a", "actor_1", created.record.id)).toBe(
      true,
    );
    expect(service.listConfigs("tenant_a")).toHaveLength(0);
    expect(() => service.getConfig("tenant_a", created.record.id)).toThrow(
      ExpoMobileExportNotFoundError,
    );
  });

  it("enforces strict tenant isolation on get, update, export, and listExports", () => {
    const { record } = service.createConfig("tenant_a", "actor_1", {
      name: "Tenant A App",
      appSlug: "tenant-a-app",
    });

    expect(service.listConfigs("tenant_b")).toHaveLength(0);
    expect(() => service.getConfig("tenant_b", record.id)).toThrow(
      ExpoMobileExportNotFoundError,
    );
    expect(() =>
      service.updateConfig("tenant_b", "actor_2", record.id, {
        name: "Hijacked",
        expectedVersion: 1,
      }),
    ).toThrow(ExpoMobileExportNotFoundError);
    expect(() =>
      service.exportBundle("tenant_b", "actor_2", record.id, {
        screens: [{ name: "Home", jsxSource: "<div><span>Hi</span></div>" }],
      }),
    ).toThrow(ExpoMobileExportNotFoundError);
    expect(() => service.listExports("tenant_b", record.id)).toThrow(
      ExpoMobileExportNotFoundError,
    );
  });

  it("enforces optimistic locking on updateConfig and rejects stale versions", () => {
    const { record } = service.createConfig("tenant_a", "actor_1", {
      name: "Mobile v1",
      appSlug: "mobile-v1",
    });

    const updated = service.updateConfig("tenant_a", "actor_1", record.id, {
      name: "Mobile v2",
      status: "paused",
      expectedVersion: 1,
    });
    expect(updated.version).toBe(2);
    expect(updated.status).toBe("paused");
    expect(updated.payload.name).toBe("Mobile v2");

    expect(() =>
      service.updateConfig("tenant_a", "actor_1", record.id, {
        name: "Stale Write",
        expectedVersion: 1,
      }),
    ).toThrow(OptimisticLockError);
  });

  it("maps web JSX tags to React Native primitives and generates QR preview under 10s", () => {
    const { record } = service.createConfig("tenant_a", "actor_1", {
      name: "Catalog Mobile",
      appSlug: "catalog-mobile",
      qrPreviewHost: "exp://preview.example.com:8081/",
    });

    const result = service.exportBundle("tenant_a", "actor_1", record.id, {
      screens: [
        {
          name: "HomeScreen",
          jsxSource:
            '<div className="hero"><p>Welcome</p><span>Live</span><img src="/logo.png" /><button onClick={go}>Buy</button></div>',
        },
        {
          name: "ProfileScreen",
          jsxSource: "<div><span>Account</span></div>",
        },
      ],
      requestedNativeModules: ["expo-camera", "expo-haptics"],
      strictAllowlist: true,
    });

    expect(result.screensExported).toBe(2);
    expect(result.blockedNativeModules).toBe(0);
    expect(result.latencyMs).toBeLessThan(10_000);
    expect(result.exportRow.qrPreviewLatencyMs).toBeLessThan(10_000);
    expect(result.bundleSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.exportRow.bundleSha256).toBe(result.bundleSha256);
    expect(result.qrPreviewUrl).toContain(
      "exp://preview.example.com:8081/--/catalog-mobile?bundle=",
    );

    const home = result.mappedScreens[0];
    expect(home.reactNativeSource).toContain("<View");
    expect(home.reactNativeSource).toContain("</View>");
    expect(home.reactNativeSource).toContain("<Text>Welcome</Text>");
    expect(home.reactNativeSource).toContain("<Text>Live</Text>");
    expect(home.reactNativeSource).toContain('<Image src="/logo.png" />');
    expect(home.reactNativeSource).toContain("<Pressable");
    expect(home.reactNativeSource).toContain("</Pressable>");
    expect(home.sourceSha256).toMatch(/^[a-f0-9]{64}$/);

    const parsedConfig = JSON.parse(result.expoConfigJson) as {
      expo: { slug: string; plugins: string[] };
    };
    expect(parsedConfig.expo.slug).toBe("catalog-mobile");
    expect(parsedConfig.expo.plugins).toEqual(["expo-camera", "expo-haptics"]);

    const history = service.listExports("tenant_a", record.id);
    expect(history).toHaveLength(1);
    expect(history[0].screensExported).toBe(2);
    expect(history[0].blockedNativeModules).toBe(0);
  });

  it("rejects disallowed unsafe native modules when strictAllowlist is true", () => {
    const { record } = service.createConfig("tenant_a", "actor_1", {
      name: "Strict App",
      appSlug: "strict-app",
    });

    expect(() =>
      service.exportBundle("tenant_a", "actor_1", record.id, {
        screens: [{ name: "Main", jsxSource: "<div><span>Test</span></div>" }],
        requestedNativeModules: ["expo-camera", "react-native-raw-fs-exec"],
        strictAllowlist: true,
      }),
    ).toThrow(ExpoMobileExportValidationError);

    expect(service.listExports("tenant_a", record.id)).toHaveLength(0);
  });

  it("filters disallowed native modules and counts blockedNativeModules when strictAllowlist is false", () => {
    const { record } = service.createConfig("tenant_a", "actor_1", {
      name: "Lenient App",
      appSlug: "lenient-app",
    });

    const result = service.exportBundle("tenant_a", "actor_1", record.id, {
      screens: [{ name: "Main", jsxSource: "<div><button>Tap</button></div>" }],
      requestedNativeModules: [
        "expo-location",
        "unsafe-native-bridge",
        "custom-root-module",
        "unsafe-native-bridge",
      ],
      strictAllowlist: false,
    });

    expect(result.blockedNativeModules).toBe(2);
    expect(result.exportRow.blockedNativeModules).toBe(2);

    const parsedConfig = JSON.parse(result.expoConfigJson) as {
      expo: { plugins: string[] };
    };
    expect(parsedConfig.expo.plugins).toEqual(["expo-location"]);
  });
});
