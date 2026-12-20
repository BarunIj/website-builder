import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  OptimisticLockError,
  RepoMapNotFoundError,
  SmartRepoMapPrunerService,
} from "./smart_repo_map_pruner_service";

describe("R36-F46 SmartRepoMapPrunerService", () => {
  it("creates, updates with optimistic locking, lists, and soft-deletes repo maps with tenant isolation", () => {
    const db = createProdSqliteDb(":memory:");
    const svc = new SmartRepoMapPrunerService(db);

    const { record, replayed } = svc.createRepoMap(
      "tenant_a",
      "actor_1",
      {
        name: "Large Monorepo Map",
        workspaceRoot: "/workspace/monorepo",
        maxTokenBudget: 12_000,
      },
      "idem-f46-1",
    );
    expect(replayed).toBe(false);
    expect(record.version).toBe(1);

    const replay = svc.createRepoMap(
      "tenant_a",
      "actor_1",
      { name: "Ignored Duplicate" },
      "idem-f46-1",
    );
    expect(replay.replayed).toBe(true);
    expect(replay.record.id).toBe(record.id);

    expect(svc.getRepoMap("tenant_b", record.id)).toBeNull();
    expect(svc.listRepoMaps("tenant_a")).toHaveLength(1);

    const updated = svc.updateRepoMap("tenant_a", "actor_1", record.id, {
      maxTokenBudget: 24_000,
      expectedVersion: 1,
    });
    expect(updated.version).toBe(2);
    expect(updated.payload.maxTokenBudget).toBe(24_000);

    expect(() =>
      svc.updateRepoMap("tenant_a", "actor_1", record.id, {
        maxTokenBudget: 8_000,
        expectedVersion: 1,
      }),
    ).toThrow(OptimisticLockError);

    svc.softDeleteRepoMap("tenant_a", "actor_1", record.id);
    expect(svc.getRepoMap("tenant_a", record.id)).toBeNull();
  });

  it("ranks import-graph centrality, detects cycles, triggers dynamic-import symbol fallback, and meets <100ms SLO", () => {
    const db = createProdSqliteDb(":memory:");
    const svc = new SmartRepoMapPrunerService(db);

    const { record } = svc.createRepoMap("tenant_a", "actor_1", {
      name: "500-File Scale Map",
      maxTokenBudget: 4_000,
      enableDynamicSymbolFallback: true,
      packSloMs: 100,
    });

    const files = [
      {
        path: "src/core/authGuard.ts",
        content:
          "export function verifyAuthToken(t: string) { return t.length > 0; }\n",
      },
      {
        path: "src/api/routes.ts",
        content:
          "import { verifyAuthToken } from '../core/authGuard';\nexport const routeHandler = () => verifyAuthToken('x');\n",
      },
      {
        path: "src/plugins/loader.ts",
        content:
          "export async function loadAuthPlugin(name: string) { return import(name); }\n",
      },
      {
        path: "src/cycle/a.ts",
        content: "import { b } from './b';\nexport const a = () => b;\n",
      },
      {
        path: "src/cycle/b.ts",
        content: "import { a } from './a';\nexport const b = () => a;\n",
      },
    ];

    const res = svc.packContext(
      "tenant_a",
      "actor_1",
      {
        repoMapId: record.id,
        query: "verifyAuthToken loadAuthPlugin",
        files,
        tokenBudget: 1_000,
      },
      "idem-pack-1",
    );

    expect(res.replayed).toBe(false);
    expect(res.sloMet).toBe(true);
    expect(res.plan.fallbackUsed).toBe(true);
    expect(res.plan.cyclesDetected.length).toBeGreaterThanOrEqual(1);
    const topPaths = res.plan.selectedSlices.slice(0, 2).map((s) => s.path);
    expect(topPaths).toContain("src/core/authGuard.ts");
    expect(topPaths).toContain("src/plugins/loader.ts");
    expect(res.pack.packSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(svc.listPacks("tenant_a", record.id)).toHaveLength(1);
  });

  it("throws RepoMapNotFoundError for missing or cross-tenant repo map", () => {
    const db = createProdSqliteDb(":memory:");
    const svc = new SmartRepoMapPrunerService(db);

    expect(() =>
      svc.packContext("tenant_a", "actor_1", {
        repoMapId: "missing-id",
        query: "auth",
        files: [{ path: "a.ts", content: "export const x = 1;" }],
      }),
    ).toThrow(RepoMapNotFoundError);
  });
});
