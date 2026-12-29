import { beforeEach, describe, expect, it } from "vitest";
import {
  OptimisticLockError,
  createProdSqliteDb,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  CircuitBreakerOpenError,
  TenantCircuitBreaker,
  buildCloudEvent,
  evaluateColdStartSla,
  selectRuntimeWithFallback,
  sha256Hex,
} from "./hybrid_sandbox_runner_adapter";
import {
  COLD_START_SLA_MS,
  F42_ALIAS,
  F42_FEATURE_ID,
  F42_ROUTE,
} from "./hybrid_sandbox_runner_schema";
import { HybridSandboxRunnerService } from "./hybrid_sandbox_runner_service";

describe("R36-F42 Hybrid WebContainers + Local Docker Sandbox Runner", () => {
  let db: ProdDb;
  let service: HybridSandboxRunnerService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new HybridSandboxRunnerService({ db });
  });

  it("exposes expected feature constants", () => {
    expect(F42_FEATURE_ID).toBe("R36-F42");
    expect(F42_ROUTE).toBe(
      "/api/v2/website_builder/hybrid-webcontainers-local-docker-sandbox-runner",
    );
    expect(F42_ALIAS).toBe("/f42-hybrid-sandbox-runner");
    expect(COLD_START_SLA_MS).toBe(3000);
  });

  it("supports full sandbox CRUD lifecycle", async () => {
    const created = await service.createSandbox(
      "tenant-a",
      "actor-1",
      "key-1",
      {
        name: "preview-sandbox",
        runtime: "docker",
        networkPolicy: "isolated",
        cpuLimit: 2,
        memoryLimitMb: 1024,
      },
    );

    expect(created.deduplicated).toBe(false);
    expect(created.event.specversion).toBe("1.0");
    const sandboxId = String(created.row.id);

    const listed = await service.listSandboxes("tenant-a");
    expect(listed.length).toBe(1);

    const fetched = await service.getSandbox("tenant-a", sandboxId);
    expect(fetched).not.toBeNull();
    expect(String(fetched?.id)).toBe(sandboxId);

    const updated = await service.updateSandbox(
      "tenant-a",
      "actor-1",
      sandboxId,
      {
        expectedVersion: Number(fetched?.version ?? 1),
        name: "preview-sandbox-v2",
        networkPolicy: "air-gapped",
      },
    );
    expect(updated).not.toBeNull();

    const deleted = await service.softDeleteSandbox(
      "tenant-a",
      "actor-1",
      sandboxId,
    );
    expect(deleted).toBe(true);

    const afterDelete = await service.getSandbox("tenant-a", sandboxId);
    expect(afterDelete).toBeNull();
  });

  it("deduplicates creates with the same idempotencyKey", async () => {
    const first = await service.createSandbox(
      "tenant-a",
      "actor-1",
      "idem-same-key",
      {
        name: "idem-sandbox",
        runtime: "docker",
        networkPolicy: "isolated",
      },
    );

    const second = await service.createSandbox(
      "tenant-a",
      "actor-1",
      "idem-same-key",
      {
        name: "idem-sandbox",
        runtime: "docker",
        networkPolicy: "isolated",
      },
    );

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(String(second.row.id)).toBe(String(first.row.id));
  });

  it("throws OptimisticLockError on stale expectedVersion", async () => {
    const created = await service.createSandbox(
      "tenant-a",
      "actor-1",
      "key-lock",
      {
        name: "lock-sandbox",
        runtime: "docker",
        networkPolicy: "isolated",
      },
    );
    const sandboxId = String(created.row.id);

    await service.updateSandbox("tenant-a", "actor-1", sandboxId, {
      expectedVersion: Number(created.row.version ?? 1),
      name: "lock-sandbox-updated",
    });

    await expect(
      service.updateSandbox("tenant-a", "actor-1", sandboxId, {
        expectedVersion: Number(created.row.version ?? 1),
        name: "lock-sandbox-stale",
      }),
    ).rejects.toBeInstanceOf(OptimisticLockError);
  });

  it("auto-falls back from Docker/Podman to WebContainer when unavailable", async () => {
    const dockerFallback = selectRuntimeWithFallback("docker", {
      simulateNoDocker: true,
    });
    expect(dockerFallback).toEqual({
      runtime: "webcontainer",
      fallbackUsed: true,
      coldStartSlaMs: 3000,
    });

    const podmanFallback = selectRuntimeWithFallback("podman", {
      simulateNoPodman: true,
    });
    expect(podmanFallback).toEqual({
      runtime: "webcontainer",
      fallbackUsed: true,
      coldStartSlaMs: 3000,
    });

    const created = await service.createSandbox(
      "tenant-a",
      "actor-1",
      "key-fallback",
      {
        name: "fallback-sandbox",
        runtime: "docker",
        networkPolicy: "isolated",
      },
    );
    const sandboxId = String(created.row.id);

    const runResult = await service.executeRun("tenant-a", "actor-1", {
      sandboxId,
      command: "node -v",
      language: "node",
      simulateNoDocker: true,
    });

    expect(runResult.runtime).toBe("webcontainer");
    expect(runResult.fallbackUsed).toBe(true);
    expect(runResult.networkPolicy).toBe("isolated");
    expect(runResult.networkIsolated).toBe(true);
  });

  it("enforces isolated network policies across create and run", async () => {
    for (const policy of ["isolated", "loopback-only", "air-gapped"] as const) {
      const created = await service.createSandbox(
        "tenant-a",
        "actor-1",
        `key-net-${policy}`,
        {
          name: `net-${policy}`,
          runtime: "docker",
          networkPolicy: policy,
        },
      );

      const run = await service.executeRun("tenant-a", "actor-1", {
        sandboxId: String(created.row.id),
        command: "echo ok",
        language: "bash",
      });

      expect(run.networkPolicy).toBe(policy);
      expect(run.networkIsolated).toBe(true);
    }
  });

  it("measures cold-start SLA (<3000ms) and computes SHA-256 log integrity", async () => {
    const slaPass = evaluateColdStartSla(245);
    expect(slaPass.passed).toBe(true);
    expect(slaPass.slaMs).toBe(3000);

    const slaFail = evaluateColdStartSla(3000);
    expect(slaFail.passed).toBe(false);

    const created = await service.createSandbox(
      "tenant-a",
      "actor-1",
      "key-sla",
      {
        name: "sla-sandbox",
        runtime: "webcontainer",
        networkPolicy: "isolated",
      },
    );
    const sandboxId = String(created.row.id);

    const runResult = await service.executeRun("tenant-a", "actor-1", {
      sandboxId,
      command: "console.log('hello')",
      language: "javascript",
    });

    expect(runResult.coldStartMs).toBeLessThan(3000);
    expect(runResult.coldStartSla.passed).toBe(true);
    expect(runResult.logSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(runResult.logSha256).toBe(
      sha256Hex(`${runResult.stdout}\n${runResult.stderr}`),
    );

    const runs = await service.listRuns("tenant-a", sandboxId);
    expect(runs.length).toBe(1);
  });

  it("enforces strict cross-tenant isolation", async () => {
    const created = await service.createSandbox(
      "tenant-a",
      "actor-a",
      "key-tenant-a",
      {
        name: "tenant-a-only",
        runtime: "docker",
        networkPolicy: "isolated",
      },
    );
    const sandboxId = String(created.row.id);

    expect(await service.getSandbox("tenant-b", sandboxId)).toBeNull();
    expect(await service.listSandboxes("tenant-b")).toEqual([]);
    expect(
      await service.softDeleteSandbox("tenant-b", "actor-b", sandboxId),
    ).toBe(false);
    expect(await service.listRuns("tenant-b", sandboxId)).toEqual([]);

    await expect(
      service.executeRun("tenant-b", "actor-b", {
        sandboxId,
        command: "whoami",
        language: "bash",
      }),
    ).rejects.toThrow();
  });

  it("opens TenantCircuitBreaker after 5 failures and resets after 30s or manual reset", async () => {
    const breaker = new TenantCircuitBreaker(5, 30_000);
    const t0 = Date.now();

    for (let i = 0; i < 4; i++) {
      breaker.recordFailure("tenant-cb", t0 - 100 + i);
      expect(breaker.getState("tenant-cb", t0 - 100 + i)).toBe("closed");
      expect(breaker.canExecute("tenant-cb", t0 - 100 + i)).toBe(true);
    }

    breaker.recordFailure("tenant-cb", t0);
    expect(breaker.getState("tenant-cb", t0)).toBe("open");
    expect(breaker.canExecute("tenant-cb", t0)).toBe(false);

    // Other tenants remain unaffected
    expect(breaker.canExecute("tenant-other", t0)).toBe(true);

    // Service rejects while open
    const cbService = new HybridSandboxRunnerService({
      db,
      circuitBreaker: breaker,
    });
    await expect(
      cbService.executeRun("tenant-cb", "actor-cb", {
        sandboxId: "missing-sandbox",
        command: "ls",
        language: "bash",
      }),
    ).rejects.toBeInstanceOf(CircuitBreakerOpenError);

    // Transitions to half-open after 30s, then closed on success
    expect(breaker.getState("tenant-cb", t0 + 30_010)).toBe("half-open");
    expect(breaker.canExecute("tenant-cb", t0 + 30_010)).toBe(true);
    breaker.recordSuccess("tenant-cb");
    expect(breaker.getState("tenant-cb", t0 + 30_010)).toBe("closed");

    // Manual reset works immediately
    for (let i = 0; i < 5; i++) {
      breaker.recordFailure("tenant-cb", t0 + 40_000);
    }
    expect(breaker.getState("tenant-cb", t0 + 40_000)).toBe("open");
    breaker.reset("tenant-cb");
    expect(breaker.getState("tenant-cb", t0 + 40_000)).toBe("closed");
  });

  it("builds valid CloudEvents v1.0 envelopes", () => {
    const evt = buildCloudEvent({
      type: "R36-F42.test",
      subject: "sbx-1",
      data: { ok: true },
    });
    expect(evt.specversion).toBe("1.0");
    expect(evt.type).toBe("R36-F42.test");
    expect(evt.subject).toBe("sbx-1");
    expect(evt.datacontenttype).toBe("application/json");
    expect(evt.data).toEqual({ ok: true });
  });
});
