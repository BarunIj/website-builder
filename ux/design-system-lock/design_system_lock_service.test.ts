import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  DesignSystemLockService,
  DesignSystemNotFoundError,
  OptimisticLockError,
} from "./design_system_lock_service";

function createTestService(): DesignSystemLockService {
  let clock = 1_700_000_000_000;
  const db = createProdSqliteDb(":memory:");
  return new DesignSystemLockService(db, () => {
    clock += 10;
    return clock;
  });
}

describe("DesignSystemLockService (R36-F57)", () => {
  it("supports CRUD operations and idempotency replay", () => {
    const service = createTestService();

    const first = service.createKit(
      "tenant-a",
      "user-1",
      {
        name: "Core Shadcn Kit",
        kitPreset: "shadcn",
        minReusePct: 95,
      },
      "idem-kit-001",
    );

    expect(first.replayed).toBe(false);
    expect(first.record.payload.name).toBe("Core Shadcn Kit");
    expect(first.record.payload.kitPreset).toBe("shadcn");
    expect(first.record.version).toBe(1);

    const replay = service.createKit(
      "tenant-a",
      "user-1",
      {
        name: "Core Shadcn Kit",
        kitPreset: "shadcn",
        minReusePct: 95,
      },
      "idem-kit-001",
    );

    expect(replay.replayed).toBe(true);
    expect(replay.record.id).toBe(first.record.id);

    const fetched = service.getKit("tenant-a", first.record.id);
    expect(fetched).not.toBeNull();
    expect(fetched?.id).toBe(first.record.id);

    const listed = service.listKits("tenant-a");
    expect(listed).toHaveLength(1);

    const updated = service.updateKit("tenant-a", "user-1", first.record.id, {
      expectedVersion: 1,
      name: "Core Shadcn Kit v2",
      status: "paused",
    });

    expect(updated.version).toBe(2);
    expect(updated.payload.name).toBe("Core Shadcn Kit v2");
    expect(updated.status).toBe("paused");
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const service = createTestService();

    const { record: kit } = service.createKit("tenant-a", "user-1", {
      name: "MUI Enterprise Kit",
      kitPreset: "mui",
    });

    service.updateKit("tenant-a", "user-1", kit.id, {
      expectedVersion: 1,
      name: "MUI Enterprise Kit v2",
    });

    expect(() =>
      service.updateKit("tenant-a", "user-1", kit.id, {
        expectedVersion: 1,
        name: "Stale Write",
      }),
    ).toThrow(OptimisticLockError);
  });

  it("enforces strict tenant isolation across reads, updates, audits, and deletes", () => {
    const service = createTestService();

    const { record: kit } = service.createKit("tenant-alpha", "user-alpha", {
      name: "Alpha Custom Tokens",
      kitPreset: "custom_dtcg",
    });

    expect(service.getKit("tenant-beta", kit.id)).toBeNull();
    expect(service.listKits("tenant-beta")).toHaveLength(0);

    expect(() =>
      service.updateKit("tenant-beta", "user-beta", kit.id, {
        expectedVersion: 1,
        name: "Hijack",
      }),
    ).toThrow(DesignSystemNotFoundError);

    expect(() =>
      service.auditDesignSystem("tenant-beta", "user-beta", kit.id, {
        imports: [
          {
            componentName: "Button",
            sourceModule: "@/components/ui/button",
            propsUsed: ["variant"],
          },
        ],
      }),
    ).toThrow(DesignSystemNotFoundError);

    expect(service.deleteKit("tenant-beta", "user-beta", kit.id)).toBe(false);
    expect(service.getKit("tenant-alpha", kit.id)).not.toBeNull();
  });

  it("passes audit when component reuse is >= 95% with valid props and DTCG tokens", () => {
    const service = createTestService();

    const { record: kit } = service.createKit("tenant-a", "user-1", {
      name: "Strict Shadcn Lock",
      kitPreset: "shadcn",
      minReusePct: 95,
    });

    const imports = Array.from({ length: 19 }, () => ({
      componentName: "Button",
      sourceModule: "@/components/ui/button",
      propsUsed: ["variant", "size", "children"],
    }));
    imports.push({
      componentName: "Card",
      sourceModule: "@/components/ui/card",
      propsUsed: ["className", "children"],
    });

    const result = service.auditDesignSystem("tenant-a", "user-1", kit.id, {
      imports,
      strictTscPropCheck: true,
    });

    expect(result.passed).toBe(true);
    expect(result.componentReusePct).toBe(100);
    expect(result.driftingImports).toHaveLength(0);
    expect(result.hallucinatedProps).toHaveLength(0);
    expect(result.dtcgViolations).toHaveLength(0);
    expect(result.auditSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("fails audit when hallucinated props are detected on a locked component", () => {
    const service = createTestService();

    const { record: kit } = service.createKit("tenant-a", "user-1", {
      name: "Prop Guard Kit",
      kitPreset: "shadcn",
      minReusePct: 90,
    });

    const result = service.auditDesignSystem("tenant-a", "user-1", kit.id, {
      imports: [
        {
          componentName: "Button",
          sourceModule: "@/components/ui/button",
          propsUsed: ["variant", "superGlow", "magicRadius"],
        },
        {
          componentName: "Input",
          sourceModule: "@/components/ui/input",
          propsUsed: ["type", "value"],
        },
      ],
      strictTscPropCheck: true,
    });

    expect(result.passed).toBe(false);
    expect(result.componentReusePct).toBe(100);
    expect(result.hallucinatedProps).toHaveLength(2);
    expect(result.hallucinatedProps.map((issue) => issue.propName)).toEqual([
      "superGlow",
      "magicRadius",
    ]);
  });

  it("fails audit on invalid W3C DTCG color token override", () => {
    const service = createTestService();

    const { record: kit } = service.createKit("tenant-a", "user-1", {
      name: "Token Guard Kit",
      kitPreset: "custom_dtcg",
      minReusePct: 90,
    });

    const result = service.auditDesignSystem("tenant-a", "user-1", kit.id, {
      imports: [
        {
          componentName: "Card",
          sourceModule: "@/components/ui/card",
          propsUsed: ["className", "children"],
        },
      ],
      dtcgOverrides: {
        "color.brand": { $value: "not-a-color", $type: "color" },
        "color.validRgb": { $value: "rgb(37, 99, 235)", $type: "color" },
        "color.validHsl": { $value: "hsl(221, 83%, 53%)", $type: "color" },
      },
    });

    expect(result.passed).toBe(false);
    expect(result.dtcgViolations).toHaveLength(1);
    expect(result.dtcgViolations[0]?.tokenName).toBe("color.brand");
    expect(result.dtcgViolations[0]?.type).toBe("color");
  });

  it("lists persisted audit ledger rows and supports soft delete", () => {
    const service = createTestService();

    const { record: kit } = service.createKit("tenant-a", "user-1", {
      name: "Ledger Test Kit",
      kitPreset: "shadcn",
      minReusePct: 95,
    });

    const audit1 = service.auditDesignSystem("tenant-a", "user-1", kit.id, {
      imports: [
        {
          componentName: "Button",
          sourceModule: "@/components/ui/button",
          propsUsed: ["variant"],
        },
      ],
    });

    const audit2 = service.auditDesignSystem("tenant-a", "user-1", kit.id, {
      imports: [
        {
          componentName: "RogueModal",
          sourceModule: "third-party-ui",
          propsUsed: [],
        },
      ],
    });

    expect(audit1.passed).toBe(true);
    expect(audit2.passed).toBe(false);
    expect(audit2.componentReusePct).toBe(0);
    expect(audit2.driftingImports).toHaveLength(1);

    const audits = service.listAudits("tenant-a", kit.id, 10);
    expect(audits).toHaveLength(2);
    const hashes = audits.map((row) => row.auditSha256);
    expect(hashes).toContain(audit1.auditSha256);
    expect(hashes).toContain(audit2.auditSha256);

    const deleted = service.deleteKit("tenant-a", "user-1", kit.id);
    expect(deleted).toBe(true);
    expect(service.getKit("tenant-a", kit.id)).toBeNull();
    expect(service.listKits("tenant-a")).toHaveLength(0);
  });
});
