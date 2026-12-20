import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  OptimisticLockError,
  WcagAuditorNotFoundError,
  WcagResponsiveAuditorService,
  computeWcagContrastRatio,
} from "./wcag_responsive_auditor_service";

function makeService(initialNow = 1_760_000_000_000) {
  let clock = initialNow;
  const db = createProdSqliteDb(":memory:");
  const service = new WcagResponsiveAuditorService(db, () => {
    clock += 5;
    return clock;
  });
  return { service, db };
}

describe("WcagResponsiveAuditorService (R36-F60)", () => {
  it("supports CRUD lifecycle and idempotency replay", () => {
    const { service } = makeService();

    const { record: first, replayed: firstReplayed } = service.createAuditor(
      "tenant-a",
      "user-1",
      {
        name: "Marketing Landing Auditor",
        wcagLevel: "AA",
        viewports: [375, 1440],
        maxHorizontalOverflowPx: 0,
        autoGeneratePatches: true,
      },
      "idem-create-1",
    );

    const { record: replayedRecord, replayed: secondReplayed } =
      service.createAuditor(
        "tenant-a",
        "user-1",
        {
          name: "Marketing Landing Auditor",
          wcagLevel: "AA",
          viewports: [375, 1440],
          maxHorizontalOverflowPx: 0,
          autoGeneratePatches: true,
        },
        "idem-create-1",
      );

    expect(firstReplayed).toBe(false);
    expect(secondReplayed).toBe(true);
    expect(replayedRecord.id).toBe(first.id);
    expect(first.version).toBe(1);

    const fetched = service.getAuditor("tenant-a", first.id);
    expect(fetched.payload.name).toBe("Marketing Landing Auditor");

    const updated = service.updateAuditor("tenant-a", "user-1", first.id, {
      expectedVersion: 1,
      wcagLevel: "AAA",
      status: "paused",
    });
    expect(updated.version).toBe(2);
    expect(updated.payload.wcagLevel).toBe("AAA");
    expect(updated.status).toBe("paused");

    const all = service.listAuditors("tenant-a");
    expect(all.length).toBe(1);
    expect(all[0].id).toBe(first.id);
  });

  it("enforces optimistic locking with OptimisticLockError on stale expectedVersion", () => {
    const { service } = makeService();

    const { record: created } = service.createAuditor("tenant-a", "user-1", {
      name: "Lock Check Auditor",
      wcagLevel: "AA",
      viewports: [375],
      maxHorizontalOverflowPx: 0,
      autoGeneratePatches: true,
    });

    service.updateAuditor("tenant-a", "user-1", created.id, {
      expectedVersion: 1,
      name: "Updated Name",
    });

    expect(() =>
      service.updateAuditor("tenant-a", "user-1", created.id, {
        expectedVersion: 1,
        name: "Stale Write",
      }),
    ).toThrow(OptimisticLockError);
  });

  it("enforces strict tenant isolation across reads, updates, and audits", () => {
    const { service } = makeService();

    const { record: auditor } = service.createAuditor("tenant-a", "user-1", {
      name: "Tenant A Only",
      wcagLevel: "AA",
      viewports: [375],
      maxHorizontalOverflowPx: 0,
      autoGeneratePatches: true,
    });

    expect(() => service.getAuditor("tenant-b", auditor.id)).toThrow(
      WcagAuditorNotFoundError,
    );
    expect(service.listAuditors("tenant-b")).toEqual([]);
    expect(() =>
      service.runAudit("tenant-b", "user-2", auditor.id, {
        viewportWidth: 375,
        elements: [
          {
            selector: "p.body",
            tag: "p",
            foregroundHex: "#111827",
            backgroundHex: "#ffffff",
            isLargeText: false,
            boundingBox: { x: 0, width: 320 },
          },
        ],
      }),
    ).toThrow(WcagAuditorNotFoundError);
  });

  it("computes W3C WCAG 2.1 contrast ratio math and enforces AA/AAA thresholds", () => {
    expect(computeWcagContrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 1);
    expect(computeWcagContrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 1);

    const { service } = makeService();
    const { record: aaAuditor } = service.createAuditor("tenant-a", "user-1", {
      name: "AA Auditor",
      wcagLevel: "AA",
      viewports: [1440],
      maxHorizontalOverflowPx: 0,
      autoGeneratePatches: true,
    });
    const { record: aaaAuditor } = service.createAuditor("tenant-a", "user-1", {
      name: "AAA Auditor",
      wcagLevel: "AAA",
      viewports: [1440],
      maxHorizontalOverflowPx: 0,
      autoGeneratePatches: true,
    });

    const grayOnWhite = {
      viewportWidth: 1440,
      elements: [
        {
          selector: "p.muted",
          tag: "p",
          foregroundHex: "#6b7280",
          backgroundHex: "#ffffff",
          isLargeText: false,
          boundingBox: { x: 0, width: 400 },
        },
      ],
    };

    // #6b7280 on #ffffff is ~4.83:1 -> passes AA normal (4.5), fails AAA normal (7.0)
    const aaRes = service.runAudit(
      "tenant-a",
      "user-1",
      aaAuditor.id,
      grayOnWhite,
    );
    expect(aaRes.passed).toBe(true);
    expect(aaRes.contrastFailures).toBe(0);

    const aaaRes = service.runAudit(
      "tenant-a",
      "user-1",
      aaaAuditor.id,
      grayOnWhite,
    );
    expect(aaaRes.passed).toBe(false);
    expect(aaaRes.contrastFailures).toBe(1);
    expect(aaaRes.patches.some((p) => p.patch.includes("#111827"))).toBe(true);
  });

  it("detects 375px mobile horizontal overflow from bounding boxes and emits CSS patch", () => {
    const { service } = makeService();
    const { record: auditor } = service.createAuditor("tenant-a", "user-1", {
      name: "Mobile Responsive Auditor",
      wcagLevel: "AA",
      viewports: [375],
      maxHorizontalOverflowPx: 0,
      autoGeneratePatches: true,
    });

    const result = service.runAudit("tenant-a", "user-1", auditor.id, {
      viewportWidth: 375,
      elements: [
        {
          selector: "div.hero-card",
          tag: "div",
          foregroundHex: "#111827",
          backgroundHex: "#ffffff",
          isLargeText: false,
          boundingBox: { x: 16, width: 400 },
        },
      ],
    });

    expect(result.passed).toBe(false);
    expect(result.horizontalOverflowPx).toBe(41);
    expect(result.violations.some((v) => v.kind === "overflow")).toBe(true);
    expect(
      result.patches.some(
        (p) => p.patchType === "css" && p.patch.includes("max-width: 100%"),
      ),
    ).toBe(true);
  });

  it("detects missing ARIA labels and image alt text and generates patches", () => {
    const { service } = makeService();
    const { record: auditor } = service.createAuditor("tenant-a", "user-1", {
      name: "ARIA Auditor",
      wcagLevel: "AA",
      viewports: [375],
      maxHorizontalOverflowPx: 0,
      autoGeneratePatches: true,
    });

    const result = service.runAudit("tenant-a", "user-1", auditor.id, {
      viewportWidth: 375,
      elements: [
        {
          selector: "img.logo",
          tag: "img",
          foregroundHex: "#111827",
          backgroundHex: "#ffffff",
          isLargeText: false,
          altText: "   ",
          boundingBox: { x: 0, width: 120 },
        },
        {
          selector: "button.menu",
          tag: "button",
          foregroundHex: "#111827",
          backgroundHex: "#ffffff",
          isLargeText: false,
          boundingBox: { x: 0, width: 44 },
        },
        {
          selector: "a.cta",
          tag: "a",
          foregroundHex: "#111827",
          backgroundHex: "#ffffff",
          isLargeText: false,
          ariaLabel: "Get started",
          boundingBox: { x: 0, width: 120 },
        },
      ],
    });

    expect(result.passed).toBe(false);
    expect(result.ariaViolations).toBe(2);
    expect(result.patches.some((p) => p.patchType === "alt")).toBe(true);
    expect(result.patches.some((p) => p.patchType === "aria")).toBe(true);
    expect(result.auditSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("lists persisted audit ledger rows and supports soft delete", () => {
    const { service } = makeService();
    const { record: auditor } = service.createAuditor("tenant-a", "user-1", {
      name: "Ledger Auditor",
      wcagLevel: "AA",
      viewports: [375, 1440],
      maxHorizontalOverflowPx: 0,
      autoGeneratePatches: true,
    });

    const run1 = service.runAudit("tenant-a", "user-1", auditor.id, {
      viewportWidth: 375,
      elements: [
        {
          selector: "h1",
          tag: "h1",
          foregroundHex: "#111827",
          backgroundHex: "#ffffff",
          isLargeText: true,
          boundingBox: { x: 0, width: 350 },
        },
      ],
    });

    const run2 = service.runAudit("tenant-a", "user-1", auditor.id, {
      viewportWidth: 1440,
      elements: [
        {
          selector: "button.submit",
          tag: "button",
          foregroundHex: "#111827",
          backgroundHex: "#ffffff",
          isLargeText: false,
          boundingBox: { x: 0, width: 120 },
        },
      ],
    });

    const audits = service.listAudits("tenant-a", auditor.id, 10);
    expect(audits.length).toBe(2);
    expect(audits.map((a) => a.auditSha256)).toContain(run1.auditSha256);
    expect(audits.map((a) => a.auditSha256)).toContain(run2.auditSha256);

    const deleted = service.deleteAuditor("tenant-a", "user-1", auditor.id);
    expect(deleted).toBe(true);
    expect(() => service.getAuditor("tenant-a", auditor.id)).toThrow(
      WcagAuditorNotFoundError,
    );
  });
});
