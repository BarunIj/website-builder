import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  BrandAssetSlotNotFoundError,
  BrandAssetSlotService,
  OptimisticLockError,
} from "./brand_asset_slot_service";

describe("R36-F56 BrandAssetSlotService", () => {
  it("supports CRUD, idempotent replay, optimistic locking, and tenant isolation", () => {
    const db = createProdSqliteDb(":memory:");
    const service = new BrandAssetSlotService(db, () => 1_700_000_000_000);

    const created = service.createSlot(
      "tenant-a",
      "actor-1",
      {
        name: "Marketing Brand Kit",
        brandName: "Nova Cloud",
        paletteHex: ["#1d4ed8", "#0f172a", "#f8fafc"],
      },
      "idem-f56-1",
    );
    expect(created.replayed).toBe(false);
    expect(created.record.version).toBe(1);

    const replayed = service.createSlot(
      "tenant-a",
      "actor-1",
      {
        name: "Marketing Brand Kit",
        brandName: "Nova Cloud",
      },
      "idem-f56-1",
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.record.id).toBe(created.record.id);

    expect(service.getSlot("tenant-b", created.record.id)).toBeNull();
    expect(service.listSlots("tenant-b")).toHaveLength(0);

    const updated = service.updateSlot(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        expectedVersion: 1,
        bundleTarget: "r2_cdn",
      },
    );
    expect(updated.version).toBe(2);
    expect(updated.payload.bundleTarget).toBe("r2_cdn");

    expect(() =>
      service.updateSlot("tenant-a", "actor-1", created.record.id, {
        expectedVersion: 1,
        name: "Stale Write",
      }),
    ).toThrow(OptimisticLockError);

    expect(service.deleteSlot("tenant-a", "actor-1", created.record.id)).toBe(
      true,
    );
    expect(service.getSlot("tenant-a", created.record.id)).toBeNull();
  });

  it("replaces broken Unsplash URLs with deterministic brand-locked SVG and zero broken URLs", () => {
    const db = createProdSqliteDb(":memory:");
    const service = new BrandAssetSlotService(db, () => 1_700_000_000_500);

    const { record } = service.createSlot("tenant-a", "actor-1", {
      name: "Hero Assets",
      brandName: "Atlas Pay",
      paletteHex: ["#0ea5e9", "#0f172a", "#ffffff"],
      preferredProvider: "r17_comfyui",
      r17Online: true,
    });

    const result = service.generateAsset("tenant-a", "actor-1", record.id, {
      slotKey: "hero-badge",
      prompt: "Minimalist geometric payment shield icon",
      assetKind: "svg_icon",
      candidateUrls: [
        "https://source.unsplash.com/random/800x600",
        "https://via.placeholder.com/150",
        "https://cdn.atlaspay.dev/verified.png",
      ],
    });

    expect(result.providerUsed).toBe("r17_comfyui");
    expect(result.degradedFallback).toBe(false);
    expect(result.brokenUrlsCount).toBe(0);
    expect(result.brokenUrlsReplaced).toHaveLength(2);
    expect(result.svgMarkup).toContain("#0ea5e9");
    expect(result.svgMarkup).toContain('data-brand="Atlas Pay"');
    expect(result.bundledAssetPath).toMatch(/^\/assets\/brand\/hero-badge-/);
    expect(result.render.assetSha256).toHaveLength(64);

    const renders = service.listRenders("tenant-a", record.id);
    expect(renders).toHaveLength(1);
    expect(renders[0]?.brokenUrlsCount).toBe(0);
  });

  it("falls back to local SVG/Lucide kit when R17 is offline or circuit breaker opens", () => {
    let now = 1_700_000_001_000;
    const db = createProdSqliteDb(":memory:");
    const service = new BrandAssetSlotService(db, () => now);

    const { record } = service.createSlot("tenant-a", "actor-1", {
      name: "Offline Resilient Kit",
      r17Online: true,
    });

    for (let i = 0; i < 5; i += 1) {
      now += 100;
      const res = service.generateAsset("tenant-a", "actor-1", record.id, {
        slotKey: `icon-${i}`,
        prompt: "Dashboard glyph",
        simulateR17Failure: true,
      });
      expect(res.providerUsed).toBe("local_svg_lucide_fallback");
      expect(res.degradedFallback).toBe(true);
    }

    now += 100;
    const circuitFallback = service.generateAsset(
      "tenant-a",
      "actor-1",
      record.id,
      {
        slotKey: "icon-circuit",
        prompt: "Analytics sparkline",
        simulateR17Failure: false,
      },
    );
    expect(circuitFallback.providerUsed).toBe("local_svg_lucide_fallback");
    expect(circuitFallback.degradedFallback).toBe(true);

    expect(() => service.listRenders("tenant-b", record.id)).toThrow(
      BrandAssetSlotNotFoundError,
    );
  });
});
