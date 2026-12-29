import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import { patchTailwindClassesLocally } from "./visual_dom_inspector_adapter";
import {
  InspectorNotFoundError,
  OptimisticLockError,
  VisualDomInspectorService,
} from "./visual_dom_inspector_service";

describe("R36-F55 VisualDomInspectorService", () => {
  let service: VisualDomInspectorService;

  beforeEach(() => {
    const db = createProdSqliteDb(":memory:");
    service = new VisualDomInspectorService(db, {
      now: () => 1_760_000_000_000,
    });
  });

  it("creates, reads, and lists inspectors with default schema values", () => {
    const created = service.createInspector(
      "tenant-a",
      "user-1",
      {
        name: "Landing Hero Inspector",
        designSystemPrefix: "tw",
        directLocalAstWrite: true,
      },
      "idem-create-1",
    );

    expect(created.deduplicated).toBe(false);
    expect(created.record.status).toBe("active");
    expect(created.record.version).toBe(1);
    expect(created.record.payload.name).toBe("Landing Hero Inspector");
    expect(created.record.payload.designSystemPrefix).toBe("tw");
    expect(created.record.payload.directLocalAstWrite).toBe(true);

    const fetched = service.getInspector("tenant-a", created.record.id);
    expect(fetched.id).toBe(created.record.id);

    const listed = service.listInspectors("tenant-a");
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(created.record.id);
  });

  it("replays identical idempotency keys without duplicating records", () => {
    const first = service.createInspector(
      "tenant-a",
      "user-1",
      {
        name: "Header Inspector",
        designSystemPrefix: "tw",
        directLocalAstWrite: true,
      },
      "idem-replay-1",
    );
    const second = service.createInspector(
      "tenant-a",
      "user-1",
      {
        name: "Header Inspector",
        designSystemPrefix: "tw",
        directLocalAstWrite: true,
      },
      "idem-replay-1",
    );

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(service.listInspectors("tenant-a")).toHaveLength(1);
  });

  it("enforces strict tenant isolation across reads, updates, overrides, and deletes", () => {
    const { record } = service.createInspector(
      "tenant-a",
      "user-1",
      {
        name: "Private Inspector",
        designSystemPrefix: "tw",
        directLocalAstWrite: true,
      },
      "idem-iso-1",
    );

    expect(() => service.getInspector("tenant-b", record.id)).toThrow(
      InspectorNotFoundError,
    );
    expect(service.listInspectors("tenant-b")).toHaveLength(0);
    expect(() =>
      service.updateInspector("tenant-b", "user-2", record.id, {
        name: "Tampered",
        expectedVersion: 1,
      }),
    ).toThrow(InspectorNotFoundError);
    expect(() =>
      service.softDeleteInspector("tenant-b", "user-2", record.id),
    ).toThrow(InspectorNotFoundError);
    expect(() =>
      service.applyOverride("tenant-b", "user-2", {
        inspectorId: record.id,
        filePath: "src/Hero.tsx",
        elementSelector: "section > button",
        sourceJsx: '<button className="p-4 bg-white">Go</button>',
        classOverrides: ["p-8"],
      }),
    ).toThrow(InspectorNotFoundError);
  });

  it("updates inspector state and increments optimistic lock version", () => {
    const { record } = service.createInspector(
      "tenant-a",
      "user-1",
      {
        name: "Card Inspector",
        designSystemPrefix: "tw",
        directLocalAstWrite: true,
      },
      "idem-upd-1",
    );

    const updated = service.updateInspector("tenant-a", "user-1", record.id, {
      name: "Card Inspector v2",
      status: "paused",
      directLocalAstWrite: false,
      expectedVersion: 1,
    });

    expect(updated.version).toBe(2);
    expect(updated.status).toBe("paused");
    expect(updated.payload.name).toBe("Card Inspector v2");
    expect(updated.payload.directLocalAstWrite).toBe(false);
  });

  it("throws OptimisticLockError on stale expectedVersion (409)", () => {
    const { record } = service.createInspector(
      "tenant-a",
      "user-1",
      {
        name: "Pricing Inspector",
        designSystemPrefix: "tw",
        directLocalAstWrite: true,
      },
      "idem-lock-1",
    );

    service.updateInspector("tenant-a", "user-1", record.id, {
      name: "Pricing Inspector v2",
      expectedVersion: 1,
    });

    expect(() =>
      service.updateInspector("tenant-a", "user-1", record.id, {
        name: "Stale Write",
        expectedVersion: 1,
      }),
    ).toThrow(OptimisticLockError);
  });

  it("soft-deletes an inspector so subsequent reads return 404", () => {
    const { record } = service.createInspector(
      "tenant-a",
      "user-1",
      {
        name: "Footer Inspector",
        designSystemPrefix: "tw",
        directLocalAstWrite: true,
      },
      "idem-del-1",
    );

    expect(service.softDeleteInspector("tenant-a", "user-1", record.id)).toBe(
      true,
    );
    expect(() => service.getInspector("tenant-a", record.id)).toThrow(
      InspectorNotFoundError,
    );
    expect(service.listInspectors("tenant-a")).toHaveLength(0);
  });

  it("resolves conflicting Tailwind utilities deterministically while preserving unrelated classes", () => {
    const sourceJsx =
      '<button className="flex items-center p-4 bg-white text-sm rounded-md font-semibold">Launch</button>';

    const result = patchTailwindClassesLocally(sourceJsx, [
      "p-8",
      "bg-indigo-600",
      "text-lg",
      "rounded-2xl",
    ]);

    expect(result.llmTokensUsed).toBe(0);
    expect(result.classesPatched).toBe(4);
    expect(result.patchedJsx).toBe(
      '<button className="flex items-center p-8 bg-indigo-600 text-lg rounded-2xl font-semibold">Launch</button>',
    );
    expect(result.patchSha256).toBe(
      createHash("sha256").update(result.patchedJsx).digest("hex"),
    );
  });

  it("keeps variant-prefixed utilities separate from base utilities", () => {
    const sourceJsx =
      '<div className="bg-white hover:bg-slate-100 p-4 md:p-6">Card</div>';

    const result = patchTailwindClassesLocally(sourceJsx, [
      "bg-slate-900",
      "p-8",
    ]);

    expect(result.llmTokensUsed).toBe(0);
    expect(result.patchedJsx).toBe(
      '<div className="bg-slate-900 hover:bg-slate-100 p-8 md:p-6">Card</div>',
    );
  });

  it("persists style overrides with strictly 0 LLM tokens and SHA-256 digest", () => {
    const { record } = service.createInspector(
      "tenant-a",
      "user-1",
      {
        name: "CTA Inspector",
        designSystemPrefix: "tw",
        directLocalAstWrite: true,
      },
      "idem-ovr-1",
    );

    const sourceJsx = '<a className="p-4 bg-white text-sm">Get Started</a>';
    const applied = service.applyOverride("tenant-a", "user-1", {
      inspectorId: record.id,
      filePath: "src/components/Cta.tsx",
      elementSelector: "main > a",
      sourceJsx,
      classOverrides: ["p-8", "bg-indigo-600", "text-lg"],
    });

    const expectedSha = createHash("sha256")
      .update(applied.patchedJsx)
      .digest("hex");

    expect(applied.llmTokensUsed).toBe(0);
    expect(applied.classesPatched).toBe(3);
    expect(applied.patchSha256).toBe(expectedSha);
    expect(applied.override.llmTokensUsed).toBe(0);
    expect(applied.override.classesPatched).toBe(3);
    expect(applied.override.patchSha256).toBe(expectedSha);

    const history = service.listOverrides("tenant-a", record.id);
    expect(history).toHaveLength(1);
    expect(history[0]?.filePath).toBe("src/components/Cta.tsx");
    expect(history[0]?.llmTokensUsed).toBe(0);
  });

  it("throws InspectorNotFoundError (404) for missing IDs across all operations", () => {
    expect(() => service.getInspector("tenant-a", "missing-id")).toThrow(
      InspectorNotFoundError,
    );
    expect(() =>
      service.updateInspector("tenant-a", "user-1", "missing-id", {
        name: "Nope",
        expectedVersion: 1,
      }),
    ).toThrow(InspectorNotFoundError);
    expect(() =>
      service.softDeleteInspector("tenant-a", "user-1", "missing-id"),
    ).toThrow(InspectorNotFoundError);
    expect(() => service.listOverrides("tenant-a", "missing-id")).toThrow(
      InspectorNotFoundError,
    );
    expect(() =>
      service.applyOverride("tenant-a", "user-1", {
        inspectorId: "missing-id",
        filePath: "src/Missing.tsx",
        elementSelector: "div",
        sourceJsx: '<div className="p-2">x</div>',
        classOverrides: ["p-4"],
      }),
    ).toThrow(InspectorNotFoundError);
  });
});
