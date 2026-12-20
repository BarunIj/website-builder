import { describe, expect, it } from "vitest";
import {
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  createProdSqliteDb,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  DEPLOY_TARGETS,
  DeployTarget,
  SOVEREIGN_DEPLOYER_FEATURE_ID,
} from "./sovereign_deployer_contracts";
import {
  SovereignDeployerNotFoundError,
  SovereignDeployerService,
} from "./sovereign_deployer_service";

describe("SovereignDeployerService (R36-F68)", () => {
  it("supports full CRUD lifecycle and soft delete", () => {
    const db = createProdSqliteDb(":memory:");
    const service = new SovereignDeployerService(db);

    const created = service.createDeployer("tenant-a", "actor-1", {
      idempotencyKey: "idem-crud-1",
      name: "Primary Edge Deployer",
      projectSlug: "acme-site",
      targetPlatform: "cloudflare_pages",
      region: "ewr",
      requiredEnvKeys: ["DATABASE_URL", "SESSION_SECRET"],
    });

    expect(created.replayed).toBe(false);
    expect(created.record.version).toBe(1);
    expect(created.record.payload.targetPlatform).toBe("cloudflare_pages");
    expect(created.record.payload.requiredEnvKeys).toEqual([
      "DATABASE_URL",
      "SESSION_SECRET",
    ]);

    const fetched = service.getDeployer("tenant-a", created.record.id);
    expect(fetched?.id).toBe(created.record.id);
    expect(fetched?.name).toBe("Primary Edge Deployer");

    const listed = service.listDeployers("tenant-a");
    expect(listed).toHaveLength(1);

    const updated = service.updateDeployer(
      "tenant-a",
      "actor-1",
      created.record.id,
      1,
      {
        name: "Primary Vercel Deployer",
        targetPlatform: "vercel",
        region: "sfo1",
        requiredEnvKeys: ["DATABASE_URL"],
        status: "paused",
      },
    );

    expect(updated?.version).toBe(2);
    expect(updated?.status).toBe("paused");
    expect(updated?.payload.targetPlatform).toBe("vercel");
    expect(updated?.payload.region).toBe("sfo1");
    expect(updated?.payload.requiredEnvKeys).toEqual(["DATABASE_URL"]);

    const deleted = service.deleteDeployer(
      "tenant-a",
      "actor-1",
      created.record.id,
    );
    expect(deleted).toBe(true);
    expect(service.getDeployer("tenant-a", created.record.id)).toBeNull();
    expect(service.listDeployers("tenant-a")).toHaveLength(0);
    expect(
      service.deleteDeployer("tenant-a", "actor-1", created.record.id),
    ).toBe(false);
  });

  it("enforces idempotency on createDeployer", () => {
    const db = createProdSqliteDb(":memory:");
    const service = new SovereignDeployerService(db);

    const first = service.createDeployer("tenant-a", "actor-1", {
      idempotencyKey: "idem-dup-key",
      name: "Idempotent Deployer",
      projectSlug: "idem-app",
      targetPlatform: "docker",
    });

    const second = service.createDeployer("tenant-a", "actor-1", {
      idempotencyKey: "idem-dup-key",
      name: "Idempotent Deployer Changed",
      projectSlug: "idem-app-2",
      targetPlatform: "fly_io",
    });

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(second.record.payload.targetPlatform).toBe("docker");
  });

  it("throws OptimisticLockError on stale version update", () => {
    const db = createProdSqliteDb(":memory:");
    const service = new SovereignDeployerService(db);

    const { record } = service.createDeployer("tenant-a", "actor-1", {
      idempotencyKey: "idem-lock-1",
      name: "Lock Test",
      projectSlug: "lock-app",
      targetPlatform: "fly_io",
    });

    const updated = service.updateDeployer(
      "tenant-a",
      "actor-1",
      record.id,
      1,
      {
        region: "lhr",
      },
    );
    expect(updated?.version).toBe(2);

    expect(() =>
      service.updateDeployer("tenant-a", "actor-1", record.id, 1, {
        region: "fra",
      }),
    ).toThrow(OptimisticLockError);
  });

  it("isolates deployers and deploy runs across tenants", () => {
    const db = createProdSqliteDb(":memory:");
    const service = new SovereignDeployerService(db);

    const { record } = service.createDeployer("tenant-a", "actor-a", {
      idempotencyKey: "idem-iso-1",
      name: "Tenant A Deployer",
      projectSlug: "tenant-a-app",
      targetPlatform: "docker",
    });

    expect(service.getDeployer("tenant-b", record.id)).toBeNull();
    expect(service.listDeployers("tenant-b")).toHaveLength(0);
    expect(
      service.updateDeployer("tenant-b", "actor-b", record.id, 1, {
        name: "Hijack",
      }),
    ).toBeNull();
    expect(service.deleteDeployer("tenant-b", "actor-b", record.id)).toBe(
      false,
    );
    expect(() =>
      service.triggerDeploy("tenant-b", "actor-b", record.id, {}),
    ).toThrow(SovereignDeployerNotFoundError);

    const run = service.triggerDeploy("tenant-a", "actor-a", record.id, {});
    expect(run.status).toBe("deployed");
    expect(service.listDeploys("tenant-a", record.id)).toHaveLength(1);
    expect(service.listDeploys("tenant-b", record.id)).toHaveLength(0);
  });

  it("blocks deploy and reports missingEnvKeys on preflight env mismatch", () => {
    const db = createProdSqliteDb(":memory:");
    const service = new SovereignDeployerService(db);

    const { record } = service.createDeployer("tenant-a", "actor-1", {
      idempotencyKey: "idem-preflight-1",
      name: "Preflight Check Deployer",
      projectSlug: "preflight-app",
      targetPlatform: "vercel",
      requiredEnvKeys: ["API_KEY", "DATABASE_URL", "JWT_SECRET"],
    });

    const result = service.triggerDeploy("tenant-a", "actor-1", record.id, {
      providedEnvKeys: ["DATABASE_URL"],
      releaseTag: "v1.0.0",
    });

    expect(result.preflightPassed).toBe(false);
    expect(result.missingEnvKeys).toEqual(["API_KEY", "JWT_SECRET"]);
    expect(result.missingEnvCount).toBe(2);
    expect(result.status).toBe("blocked_preflight");
    expect(result.manifest).toBeNull();
    expect(result.deploySha256).toMatch(/^[a-f0-9]{64}$/);

    const runs = service.listDeploys("tenant-a", record.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].preflightPassed).toBe(0);
    expect(runs[0].missingEnvCount).toBe(2);
    expect(runs[0].deploySha256).toBe(result.deploySha256);
  });

  it("generates manifests for all 4 target adapters (CF/Vercel/Fly/Docker)", () => {
    const db = createProdSqliteDb(":memory:");
    const service = new SovereignDeployerService(db);

    const expectedAdapters: Record<
      DeployTarget,
      { adapterName: string; filename: string; snippet: string }
    > = {
      cloudflare_pages: {
        adapterName: "nitro",
        filename: "nitro.config.ts",
        snippet: 'preset: "cloudflare-pages"',
      },
      vercel: {
        adapterName: "opennext",
        filename: "open-next.config.json",
        snippet: '"adapter": "opennext"',
      },
      fly_io: {
        adapterName: "fly_toml",
        filename: "fly.toml",
        snippet: "[http_service]",
      },
      docker: {
        adapterName: "dockerfile",
        filename: "Dockerfile",
        snippet: "FROM node:20-alpine AS builder",
      },
    };

    for (const target of DEPLOY_TARGETS) {
      const { record } = service.createDeployer("tenant-a", "actor-1", {
        idempotencyKey: `idem-target-${target}`,
        name: `Deployer ${target}`,
        projectSlug: `app-${target.replaceAll("_", "-")}`,
        targetPlatform: target,
        region: "iad",
        requiredEnvKeys: ["DATABASE_URL"],
      });

      const res = service.triggerDeploy("tenant-a", "actor-1", record.id, {
        providedEnvKeys: ["DATABASE_URL"],
        releaseTag: "v2.0.0",
      });

      expect(res.preflightPassed).toBe(true);
      expect(res.status).toBe("deployed");
      expect(res.manifest?.adapterName).toBe(
        expectedAdapters[target].adapterName,
      );
      expect(res.manifest?.filename).toBe(expectedAdapters[target].filename);
      expect(res.manifest?.content).toContain(expectedAdapters[target].snippet);
      expect(res.deploySha256).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it("opens TenantCircuitBreaker after 5 failures and returns fallback_degraded", () => {
    let now = 1_700_000_000_000;
    const db = createProdSqliteDb(":memory:");
    const breaker = new TenantCircuitBreaker(5, 30_000, 30_000, () => now);
    const service = new SovereignDeployerService(db, {
      nowMs: () => now,
      circuitBreaker: breaker,
    });

    const { record } = service.createDeployer("tenant-cb", "actor-1", {
      idempotencyKey: "idem-cb-1",
      name: "Breaker Deployer",
      projectSlug: "cb-app",
      targetPlatform: "docker",
    });

    for (let i = 0; i < 5; i++) {
      now += 100;
      const failRes = service.triggerDeploy("tenant-cb", "actor-1", record.id, {
        simulateAdapterFailure: true,
        releaseTag: `fail-${i}`,
      });
      expect(failRes.status).toBe("fallback_degraded");
      expect(failRes.fallbackUsed).toBe(true);
    }

    now += 100;
    const openRes = service.triggerDeploy("tenant-cb", "actor-1", record.id, {
      releaseTag: "while-open",
    });
    expect(openRes.circuitBreakerOpen).toBe(true);
    expect(openRes.fallbackUsed).toBe(true);
    expect(openRes.status).toBe("fallback_degraded");
    expect(openRes.manifest).toBeNull();

    // Advance past cooldown window to verify recovery
    now += 31_000;
    const recovered = service.triggerDeploy("tenant-cb", "actor-1", record.id, {
      releaseTag: "after-cooldown",
    });
    expect(recovered.circuitBreakerOpen).toBe(false);
    expect(recovered.status).toBe("deployed");
    expect(recovered.manifest).not.toBeNull();
  });

  it("persists immutable deploy runs and usage ledger records", () => {
    const db = createProdSqliteDb(":memory:");
    const service = new SovereignDeployerService(db);
    const usageRepo = new DrizzleUsageLedgerRepository(db);

    const { record } = service.createDeployer("tenant-led", "actor-9", {
      idempotencyKey: "idem-ledger-1",
      name: "Ledger Deployer",
      projectSlug: "ledger-app",
      targetPlatform: "fly_io",
      requiredEnvKeys: ["TOKEN"],
    });

    service.triggerDeploy("tenant-led", "actor-9", record.id, {
      providedEnvKeys: ["TOKEN"],
      releaseTag: "v1.0.0",
    });
    service.triggerDeploy("tenant-led", "actor-9", record.id, {
      providedEnvKeys: [],
      releaseTag: "v1.0.1",
    });

    const runs = service.listDeploys("tenant-led", record.id);
    expect(runs).toHaveLength(2);
    expect(runs.every((r) => r.tenantId === "tenant-led")).toBe(true);
    expect(runs.every((r) => r.deployerId === record.id)).toBe(true);
    expect(runs.every((r) => r.deploySha256.length === 64)).toBe(true);

    const ledgerEntries = usageRepo.listByTenant(
      "tenant-led",
      SOVEREIGN_DEPLOYER_FEATURE_ID,
    );
    expect(ledgerEntries).toHaveLength(3); // 1 create + 2 triggerDeploy
    expect(ledgerEntries.some((e) => e.operation === "create_deployer")).toBe(
      true,
    );
    expect(
      ledgerEntries.some((e) =>
        e.operation.startsWith("trigger_deploy:fly_io:deployed"),
      ),
    ).toBe(true);
    expect(
      ledgerEntries.some((e) =>
        e.operation.startsWith("trigger_deploy:fly_io:blocked_preflight"),
      ),
    ).toBe(true);
  });
});
