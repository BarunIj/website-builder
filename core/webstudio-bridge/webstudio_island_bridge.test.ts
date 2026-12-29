import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  BridgeNotFoundError,
  OptimisticLockError,
  WebstudioIslandBridgeService,
} from "./webstudio_island_bridge_service";

function createTestService(): WebstudioIslandBridgeService {
  const db = createProdSqliteDb(":memory:");
  return new WebstudioIslandBridgeService(db);
}

describe("WebstudioIslandBridgeService (R36-F54)", () => {
  it("supports full CRUD lifecycle for bridges", async () => {
    const service = createTestService();
    const { bridge, deduplicated } = await service.createBridge({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "crud-1",
      input: { name: "Primary Hero Bridge" },
    });

    expect(deduplicated).toBe(false);
    expect(bridge.status).toBe("active");
    expect(bridge.version).toBe(1);
    expect(bridge.payload.cssLayerName).toBe("wb-island");
    expect(bridge.payload.enforceScopedCssLayer).toBe(true);

    const fetched = await service.getBridge({
      tenantId: "tenant-a",
      bridgeId: bridge.id,
    });
    expect(fetched.id).toBe(bridge.id);

    const listed = await service.listBridges({ tenantId: "tenant-a" });
    expect(listed).toHaveLength(1);

    const updated = await service.updateBridge({
      tenantId: "tenant-a",
      actorId: "actor-1",
      bridgeId: bridge.id,
      input: {
        name: "Renamed Hero Bridge",
        status: "paused",
        cssLayerName: "r05-island",
        expectedVersion: 1,
      },
    });
    expect(updated.version).toBe(2);
    expect(updated.status).toBe("paused");
    expect(updated.payload.name).toBe("Renamed Hero Bridge");
    expect(updated.payload.cssLayerName).toBe("r05-island");

    const deleted = await service.softDeleteBridge({
      tenantId: "tenant-a",
      actorId: "actor-1",
      bridgeId: bridge.id,
    });
    expect(deleted).toBe(true);

    await expect(
      service.getBridge({ tenantId: "tenant-a", bridgeId: bridge.id }),
    ).rejects.toBeInstanceOf(BridgeNotFoundError);
  });

  it("enforces strict tenant isolation across reads, updates, deletes, and syncs", async () => {
    const service = createTestService();
    const { bridge } = await service.createBridge({
      tenantId: "tenant-a",
      actorId: "actor-a",
      idempotencyKey: "iso-1",
      input: { name: "Tenant A Bridge" },
    });

    expect(await service.listBridges({ tenantId: "tenant-b" })).toHaveLength(0);

    await expect(
      service.getBridge({ tenantId: "tenant-b", bridgeId: bridge.id }),
    ).rejects.toBeInstanceOf(BridgeNotFoundError);

    await expect(
      service.updateBridge({
        tenantId: "tenant-b",
        actorId: "actor-b",
        bridgeId: bridge.id,
        input: { name: "Hijacked", expectedVersion: 1 },
      }),
    ).rejects.toBeInstanceOf(BridgeNotFoundError);

    await expect(
      service.softDeleteBridge({
        tenantId: "tenant-b",
        actorId: "actor-b",
        bridgeId: bridge.id,
      }),
    ).rejects.toBeInstanceOf(BridgeNotFoundError);

    await expect(
      service.syncIsland({
        tenantId: "tenant-b",
        actorId: "actor-b",
        input: {
          bridgeId: bridge.id,
          componentName: "PricingCard",
          direction: "export_to_r05",
          sourceProps: [{ name: "title", type: "string", required: true }],
        },
      }),
    ).rejects.toBeInstanceOf(BridgeNotFoundError);

    await expect(
      service.listSyncs({ tenantId: "tenant-b", bridgeId: bridge.id }),
    ).rejects.toBeInstanceOf(BridgeNotFoundError);
  });

  it("replays identical create requests via idempotency key", async () => {
    const service = createTestService();
    const first = await service.createBridge({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-key-1",
      input: { name: "Idempotent Bridge" },
    });
    const second = await service.createBridge({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-key-1",
      input: { name: "Idempotent Bridge" },
    });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.bridge.id).toBe(first.bridge.id);
  });

  it("throws OptimisticLockError on stale expectedVersion", async () => {
    const service = createTestService();
    const { bridge } = await service.createBridge({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "lock-1",
      input: { name: "Versioned Bridge" },
    });

    await service.updateBridge({
      tenantId: "tenant-a",
      actorId: "actor-1",
      bridgeId: bridge.id,
      input: { name: "Version 2", expectedVersion: 1 },
    });

    await expect(
      service.updateBridge({
        tenantId: "tenant-a",
        actorId: "actor-1",
        bridgeId: bridge.id,
        input: { name: "Stale Write", expectedVersion: 1 },
      }),
    ).rejects.toBeInstanceOf(OptimisticLockError);
  });

  it("exports and imports islands with 100% prop-schema parity roundtrip", async () => {
    const service = createTestService();
    const { bridge } = await service.createBridge({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "roundtrip-1",
      input: { name: "Roundtrip Bridge" },
    });

    const props = [
      { name: "headline", type: "string" as const, required: true },
      { name: "columns", type: "number" as const, defaultValue: "3" },
      { name: "content", type: "slot" as const },
    ];

    const exported = await service.syncIsland({
      tenantId: "tenant-a",
      actorId: "actor-1",
      input: {
        bridgeId: bridge.id,
        componentName: "FeatureGrid",
        direction: "export_to_r05",
        sourceProps: props,
      },
    });

    expect(exported.propParityPct).toBe(100);
    expect(exported.mismatchedProps).toEqual([]);
    expect(exported.esmManifest.format).toBe("r05-webstudio-island-esm");
    expect(exported.esmManifest.entryModule).toBe("./islands/FeatureGrid.mjs");
    expect(exported.manifestSha256).toMatch(/^[a-f0-9]{64}$/);

    const imported = await service.syncIsland({
      tenantId: "tenant-a",
      actorId: "actor-1",
      input: {
        bridgeId: bridge.id,
        componentName: "FeatureGrid",
        direction: "import_from_r05",
        sourceProps: exported.esmManifest.props,
        targetProps: props,
      },
    });

    expect(imported.propParityPct).toBe(100);
    expect(imported.mismatchedProps).toEqual([]);

    const syncs = await service.listSyncs({
      tenantId: "tenant-a",
      bridgeId: bridge.id,
    });
    expect(syncs).toHaveLength(2);
  });

  it("detects prop-schema mismatches when targetProps drift", async () => {
    const service = createTestService();
    const { bridge } = await service.createBridge({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "drift-1",
      input: { name: "Drift Bridge" },
    });

    const result = await service.syncIsland({
      tenantId: "tenant-a",
      actorId: "actor-1",
      input: {
        bridgeId: bridge.id,
        componentName: "PricingTable",
        direction: "import_from_r05",
        sourceProps: [
          { name: "title", type: "string", required: true },
          { name: "price", type: "number", required: true },
          { name: "highlighted", type: "boolean", defaultValue: "false" },
        ],
        targetProps: [
          { name: "title", type: "string", required: true },
          { name: "price", type: "string", required: true },
          { name: "legacyBadge", type: "enum" },
        ],
      },
    });

    expect(result.propParityPct).toBe(25);
    expect(result.mismatchedProps).toEqual([
      "highlighted",
      "legacyBadge",
      "price",
    ]);
  });

  it("wraps raw CSS inside @layer to prevent Tailwind clashes", async () => {
    const service = createTestService();
    const { bridge } = await service.createBridge({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "css-1",
      input: {
        name: "Scoped CSS Bridge",
        cssLayerName: "wb-r05-island",
        enforceScopedCssLayer: true,
      },
    });

    const result = await service.syncIsland({
      tenantId: "tenant-a",
      actorId: "actor-1",
      input: {
        bridgeId: bridge.id,
        componentName: "Navbar",
        direction: "export_to_r05",
        sourceProps: [{ name: "brand", type: "string", required: true }],
        rawCss: ".btn { padding: 12px; color: #111; }",
      },
    });

    expect(result.scopedCss).toBe(
      "@layer wb-r05-island {\n  .btn { padding: 12px; color: #111; }\n}",
    );
    expect(result.sync.scopedLayerApplied).toBe(1);
    expect(result.esmManifest.scopedLayerApplied).toBe(true);
  });

  it("skips @layer wrapping when enforceScopedCssLayer is false", async () => {
    const service = createTestService();
    const { bridge } = await service.createBridge({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "css-unscoped-1",
      input: {
        name: "Unscoped CSS Bridge",
        enforceScopedCssLayer: false,
      },
    });

    const result = await service.syncIsland({
      tenantId: "tenant-a",
      actorId: "actor-1",
      input: {
        bridgeId: bridge.id,
        componentName: "LegacyBanner",
        direction: "export_to_r05",
        sourceProps: [{ name: "text", type: "string" }],
        rawCss: ".banner { margin: 0; }",
      },
    });

    expect(result.scopedCss).toBe(".banner { margin: 0; }");
    expect(result.sync.scopedLayerApplied).toBe(0);
    expect(result.esmManifest.scopedLayerApplied).toBe(false);
  });

  it("returns 404 BridgeNotFoundError for missing bridge IDs", async () => {
    const service = createTestService();

    await expect(
      service.getBridge({ tenantId: "tenant-a", bridgeId: "missing-id" }),
    ).rejects.toBeInstanceOf(BridgeNotFoundError);

    await expect(
      service.updateBridge({
        tenantId: "tenant-a",
        actorId: "actor-1",
        bridgeId: "missing-id",
        input: { name: "Nope", expectedVersion: 1 },
      }),
    ).rejects.toBeInstanceOf(BridgeNotFoundError);

    await expect(
      service.softDeleteBridge({
        tenantId: "tenant-a",
        actorId: "actor-1",
        bridgeId: "missing-id",
      }),
    ).rejects.toBeInstanceOf(BridgeNotFoundError);

    await expect(
      service.syncIsland({
        tenantId: "tenant-a",
        actorId: "actor-1",
        input: {
          bridgeId: "missing-id",
          componentName: "Ghost",
          direction: "export_to_r05",
          sourceProps: [{ name: "id", type: "string" }],
        },
      }),
    ).rejects.toBeInstanceOf(BridgeNotFoundError);

    await expect(
      service.listSyncs({ tenantId: "tenant-a", bridgeId: "missing-id" }),
    ).rejects.toBeInstanceOf(BridgeNotFoundError);
  });
});
