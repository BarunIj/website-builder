import { beforeEach, describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  applySurgicalPatch,
  buildCloudEvent,
  CircuitBreakerOpenError,
  sha256Hex,
  TenantCircuitBreaker,
} from "./ast_surgical_patcher_adapter";
import {
  F45_ALIAS,
  F45_FEATURE_ID,
  F45_ROUTE,
} from "./ast_surgical_patcher_schema";
import {
  AstSurgicalPatcherService,
  OptimisticLockError,
  PatcherNotFoundError,
} from "./ast_surgical_patcher_service";

describe("R36-F45 Tree-sitter Surgical AST Search-and-Replace Patcher", () => {
  let service: AstSurgicalPatcherService;

  beforeEach(() => {
    const db = createProdSqliteDb(":memory:");
    service = new AstSurgicalPatcherService({ db });
  });

  it("exports expected feature constants and CloudEvent v1.0 helper", () => {
    expect(F45_FEATURE_ID).toBe("R36-F45");
    expect(F45_ROUTE).toBe(
      "/api/v2/website_builder/tree-sitter-surgical-ast-search-and-replace-patcher",
    );
    expect(F45_ALIAS).toBe("/f45-ast-surgical-patcher");

    const evt = buildCloudEvent({
      type: "R36-F45.patch.applied",
      source: F45_ROUTE,
      tenantId: "tenant-a",
      data: { ok: true },
    });
    expect(evt.specversion).toBe("1.0");
    expect(evt.datacontenttype).toBe("application/json");
    expect(evt.tenantid).toBe("tenant-a");
    expect(evt.data).toEqual({ ok: true });
  });

  it("supports full CRUD lifecycle and soft delete", async () => {
    const created = await service.createPatcher("tenant-a", "user-1", "key-1", {
      name: "Primary TS Patcher",
      language: "typescript",
    });

    expect(created.deduplicated).toBe(false);
    expect(created.patcher.name).toBe("Primary TS Patcher");
    expect(created.patcher.fuzzyMatchEnabled).toBe(true);
    expect(created.patcher.version).toBe(1);

    const listed = await service.listPatchers("tenant-a");
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(created.patcher.id);

    const fetched = await service.getPatcher("tenant-a", created.patcher.id);
    expect(fetched?.id).toBe(created.patcher.id);

    const updated = await service.updatePatcher(
      "tenant-a",
      "user-2",
      created.patcher.id,
      {
        expectedVersion: 1,
        name: "Updated TS Patcher",
        fuzzyMatchEnabled: false,
      },
    );
    expect(updated.patcher.version).toBe(2);
    expect(updated.patcher.name).toBe("Updated TS Patcher");
    expect(updated.patcher.fuzzyMatchEnabled).toBe(false);

    const deleted = await service.softDeletePatcher(
      "tenant-a",
      "user-2",
      created.patcher.id,
    );
    expect(deleted.deleted).toBe(true);

    expect(await service.getPatcher("tenant-a", created.patcher.id)).toBeNull();
    expect(await service.listPatchers("tenant-a")).toHaveLength(0);
  });

  it("enforces idempotency on createPatcher", async () => {
    const first = await service.createPatcher(
      "tenant-a",
      "user-1",
      "idem-100",
      {
        name: "Idempotent Patcher",
        language: "tsx",
      },
    );
    const second = await service.createPatcher(
      "tenant-a",
      "user-1",
      "idem-100",
      {
        name: "Idempotent Patcher Duplicate",
        language: "tsx",
      },
    );

    expect(second.deduplicated).toBe(true);
    expect(second.patcher.id).toBe(first.patcher.id);
    expect(await service.listPatchers("tenant-a")).toHaveLength(1);
  });

  it("enforces optimistic locking on updatePatcher", async () => {
    const { patcher } = await service.createPatcher(
      "tenant-a",
      "user-1",
      "key-lock",
      {
        name: "Locked Patcher",
        language: "typescript",
      },
    );

    await service.updatePatcher("tenant-a", "user-1", patcher.id, {
      expectedVersion: 1,
      name: "Version 2 Name",
    });

    await expect(
      service.updatePatcher("tenant-a", "user-2", patcher.id, {
        expectedVersion: 1,
        name: "Stale Update",
      }),
    ).rejects.toBeInstanceOf(OptimisticLockError);
  });

  it("handles all 3 fuzzy match tiers and no-match failure", () => {
    const source = [
      "export function greet(name: string): string {",
      "  const prefix = 'Hello';",
      "  return `${prefix}, ${name}!`;",
      "}",
    ].join("\n");

    // Tier 1: exact match
    const tier1 = applySurgicalPatch({
      filePath: "greet.ts",
      originalSource: source,
      searchBlock: "  const prefix = 'Hello';",
      replaceBlock: "  const prefix = 'Welcome';",
    });
    expect(tier1.applied).toBe(true);
    expect(tier1.matchTier).toBe("exact");
    expect(tier1.patchedSource).toContain("const prefix = 'Welcome';");

    // Tier 2: whitespace-normalized match
    const tier2 = applySurgicalPatch({
      filePath: "greet.ts",
      originalSource: source,
      searchBlock:
        "const   prefix   =   'Hello';\nreturn   `${prefix},   ${name}!`;",
      replaceBlock: "  const prefix = 'Hi';\n  return `${prefix}, ${name}.`;",
    });
    expect(tier2.applied).toBe(true);
    expect(tier2.matchTier).toBe("whitespace-normalized");
    expect(tier2.patchedSource).toContain("const prefix = 'Hi';");

    // Tier 3: anchor-window similarity match
    const tier3 = applySurgicalPatch({
      filePath: "greet.ts",
      originalSource: source,
      searchBlock: [
        "export function greet(name: string) {",
        "  const prefix = 'Hello there';",
        "  return `${prefix}, ${name}!`;",
      ].join("\n"),
      replaceBlock: [
        "export function greet(name: string): string {",
        "  const prefix = 'Greetings';",
        "  return `${prefix}, ${name}!`;",
      ].join("\n"),
    });
    expect(tier3.applied).toBe(true);
    expect(tier3.matchTier).toBe("anchor-window");
    expect(tier3.patchedSource).toContain("const prefix = 'Greetings';");

    // No-match
    const noMatch = applySurgicalPatch({
      filePath: "greet.ts",
      originalSource: source,
      searchBlock:
        "completely unrelated nonexistent code block\nwith zero overlap",
      replaceBlock: "replacement",
    });
    expect(noMatch.applied).toBe(false);
    expect(noMatch.matchTier).toBe("no-match");
    expect(noMatch.patchedSource).toBe(source);
    expect(noMatch.reductionPct).toBe(0);
    expect(noMatch.unifiedDiff).toBe("");
    expect(noMatch.diffSha256).toBe(sha256Hex(""));
  });

  it("calculates ~82% token reduction on a large file with a small surgical edit", async () => {
    const { patcher } = await service.createPatcher(
      "tenant-a",
      "user-1",
      "key-tok",
      {
        name: "Token Reduction Patcher",
        language: "typescript",
      },
    );

    const fillerLines = Array.from(
      { length: 24 },
      (_, idx) => `export const section${idx} = "placeholder content ${idx}";`,
    );
    const targetBlock = [
      "export function computeHeroTitle(): string {",
      '  return "Old Headline";',
      "}",
    ].join("\n");
    const replacementBlock = [
      "export function computeHeroTitle(): string {",
      '  return "New Headline";',
      "}",
    ].join("\n");
    const largeSource = [
      ...fillerLines.slice(0, 12),
      targetBlock,
      ...fillerLines.slice(12),
    ].join("\n");

    const res = await service.applyPatch("tenant-a", "user-1", {
      patcherId: patcher.id,
      filePath: "src/page.ts",
      originalSource: largeSource,
      searchBlock: targetBlock,
      replaceBlock: replacementBlock,
    });

    expect(res.applied).toBe(true);
    expect(res.matchTier).toBe("exact");
    expect(res.reductionPct).toBeGreaterThanOrEqual(75);
    expect(res.reductionPct).toBeLessThanOrEqual(92);

    const ops = await service.listOperations("tenant-a", patcher.id);
    expect(ops).toHaveLength(1);
    expect(ops[0].diffSha256).toBe(res.diffSha256);
  });

  it("produces deterministic SHA-256 diff hashes", () => {
    const params = {
      filePath: "src/app.ts",
      originalSource: "const a = 1;\nconst b = 2;\nconst c = 3;",
      searchBlock: "const b = 2;",
      replaceBlock: "const b = 42;",
    };
    const run1 = applySurgicalPatch(params);
    const run2 = applySurgicalPatch(params);

    expect(run1.diffSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(run1.diffSha256).toBe(run2.diffSha256);
    expect(run1.diffSha256).toBe(sha256Hex(run1.unifiedDiff));
  });

  it("enforces strict cross-tenant isolation", async () => {
    const { patcher } = await service.createPatcher(
      "tenant-a",
      "user-a",
      "key-iso",
      {
        name: "Tenant A Patcher",
        language: "typescript",
      },
    );

    await service.applyPatch("tenant-a", "user-a", {
      patcherId: patcher.id,
      filePath: "index.ts",
      originalSource: "export const v = 1;",
      searchBlock: "export const v = 1;",
      replaceBlock: "export const v = 2;",
    });

    expect(await service.getPatcher("tenant-b", patcher.id)).toBeNull();
    expect(await service.listPatchers("tenant-b")).toHaveLength(0);
    expect(await service.listOperations("tenant-b", patcher.id)).toHaveLength(
      0,
    );

    await expect(
      service.updatePatcher("tenant-b", "user-b", patcher.id, {
        expectedVersion: 1,
        name: "Hijack",
      }),
    ).rejects.toBeInstanceOf(PatcherNotFoundError);

    await expect(
      service.softDeletePatcher("tenant-b", "user-b", patcher.id),
    ).rejects.toBeInstanceOf(PatcherNotFoundError);
  });

  it("opens tenant circuit breaker after 5 failures and recovers after 30s cooldown", async () => {
    const breaker = new TenantCircuitBreaker(5, 30_000);
    const db = createProdSqliteDb(":memory:");
    const breakerService = new AstSurgicalPatcherService({
      db,
      circuitBreaker: breaker,
    });

    const { patcher } = await breakerService.createPatcher(
      "tenant-cb",
      "user-1",
      "key-cb",
      {
        name: "Breaker Patcher",
        language: "typescript",
      },
    );

    for (let i = 0; i < 5; i += 1) {
      const res = await breakerService.applyPatch("tenant-cb", "user-1", {
        patcherId: patcher.id,
        filePath: "broken.ts",
        originalSource: "export const ok = true;",
        searchBlock: "nonexistent symbol block",
        replaceBlock: "export const ok = false;",
      });
      expect(res.applied).toBe(false);
    }

    expect(breaker.getState("tenant-cb")).toBe("open");

    await expect(
      breakerService.applyPatch("tenant-cb", "user-1", {
        patcherId: patcher.id,
        filePath: "broken.ts",
        originalSource: "export const ok = true;",
        searchBlock: "export const ok = true;",
        replaceBlock: "export const ok = false;",
      }),
    ).rejects.toBeInstanceOf(CircuitBreakerOpenError);

    // After 30s cooldown, breaker enters half-open and allows retry
    const afterCooldown = Date.now() + 30_001;
    expect(breaker.getState("tenant-cb", afterCooldown)).toBe("half-open");
    expect(breaker.canExecute("tenant-cb", afterCooldown)).toBe(true);
  });
});
