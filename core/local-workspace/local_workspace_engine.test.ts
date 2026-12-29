import { describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
} from "../../src/server/prod/db_repositories";
import {
  computeLocalTokenTaxSavings,
  TenantCircuitBreaker,
} from "./local_workspace_engine_adapter";
import {
  LocalWorkspaceEngineService,
  LocalWorkspaceNotFoundError,
} from "./local_workspace_engine_service";

describe("R36-F41 Local-First Zero-Token-Tax Workspace Engine", () => {
  it("supports CRUD, idempotency deduplication, optimistic locking, and soft delete", () => {
    const db = createProdSqliteDb(":memory:");
    {
      const svc = new LocalWorkspaceEngineService({ db });

      const first = svc.createWorkspace("tenant-a", "actor-1", "idem-1", {
        name: "My Local App",
        rootPath: "/projects/my-local-app",
        provider: "local-ollama",
      });
      expect(first.deduplicated).toBe(false);
      expect(first.event.specversion).toBe("1.0");

      const dup = svc.createWorkspace("tenant-a", "actor-1", "idem-1", {
        name: "My Local App",
        rootPath: "/projects/my-local-app",
      });
      expect(dup.deduplicated).toBe(true);
      expect(dup.row.id).toBe(first.row.id);

      expect(svc.listWorkspaces("tenant-a")).toHaveLength(1);
      expect(svc.listWorkspaces("tenant-b")).toHaveLength(0);

      const updated = svc.updateWorkspace("tenant-a", "actor-1", first.row.id, {
        expectedVersion: 1,
        provider: "byok-openai",
      });
      expect(updated?.version).toBe(2);

      expect(() =>
        svc.updateWorkspace("tenant-a", "actor-1", first.row.id, {
          expectedVersion: 1,
          name: "Stale Update",
        }),
      ).toThrow(OptimisticLockError);

      expect(svc.softDeleteWorkspace("tenant-a", "actor-1", first.row.id)).toBe(
        true,
      );
      expect(svc.getWorkspace("tenant-a", first.row.id)).toBeNull();
    }
  });

  it("indexes local entries with SHA-256 integrity, enforces <200ms boot SLA, and isolates tenants", () => {
    const db = createProdSqliteDb(":memory:");
    {
      const svc = new LocalWorkspaceEngineService({ db });
      const { row } = svc.createWorkspace("tenant-a", "actor-1", "idem-idx", {
        name: "Sovereign Studio",
        rootPath: "/studio",
      });

      const indexed = svc.indexEntry("tenant-a", {
        workspaceId: row.id,
        relativePath: "src/App.tsx",
        content: "export function App() { return <div>Hello Local</div>; }",
        permissionScope: "read-write",
      });
      expect(indexed.entry.contentSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(indexed.savings.localCostUsd).toBe(0);
      expect(indexed.savings.savingsPct).toBe(100);

      const boot = svc.bootWorkspace("tenant-a", row.id);
      expect(boot.sla.withinSla).toBe(true);
      expect(boot.entries).toHaveLength(1);

      expect(() => svc.bootWorkspace("tenant-b", row.id)).toThrow(
        LocalWorkspaceNotFoundError,
      );
      expect(svc.listEntries("tenant-b", row.id)).toHaveLength(0);
    }
  });

  it("rejects path traversal and opens/resets circuit breaker after 5 failures", () => {
    const db = createProdSqliteDb(":memory:");
    {
      const svc = new LocalWorkspaceEngineService({ db });
      expect(() =>
        svc.createWorkspace("tenant-a", "actor-1", "idem-bad", {
          name: "Bad",
          rootPath: "../../etc/passwd",
        }),
      ).toThrow();

      const cb = new TenantCircuitBreaker(5, 30_000, 30_000);
      for (let i = 0; i < 4; i++) {
        expect(cb.recordFailure("tenant-a", 1_000 + i)).toBe(false);
      }
      expect(cb.recordFailure("tenant-a", 1_005)).toBe(true);
      expect(cb.isOpen("tenant-a", 2_000)).toBe(true);
      cb.recordSuccess("tenant-a");
      expect(cb.isOpen("tenant-a", 2_000)).toBe(false);

      expect(computeLocalTokenTaxSavings({ fileBytes: 0 }).savingsPct).toBe(0);
    }
  });
});
