import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  OptimisticLockError,
  type ProdDb,
  createProdSqliteDb,
} from "../../src/server/prod/db_repositories";
import {
  AgentAccessDeniedError,
  SandboxQuotaExceededError,
} from "./app_builder_mcp_contracts";
import { AppBuilderMcpService } from "./app_builder_mcp_service";

describe("AppBuilderMcpService (R36-F75)", () => {
  let db: ProdDb;
  let clock: number;
  let service: AppBuilderMcpService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    clock = 1_760_000_000_000;
    service = new AppBuilderMcpService(db, () => clock);
  });

  afterEach(() => {
    db.$client.close();
  });

  it("supports CRUD, idempotency, optimistic locking, and tenant isolation", () => {
    const created = service.createServer(
      "tenant-a",
      "actor-1",
      { name: "Primary MCP Server" },
      "idem-f75-1",
    );
    expect(created.replayed).toBe(false);
    expect(created.record.version).toBe(1);
    expect(created.record.payload.activeSandboxes).toEqual([]);
    expect(created.record.payload.maxConcurrentSandboxes).toBe(3);
    expect(created.record.payload.slaTargetMs).toBe(5000);

    const replay = service.createServer(
      "tenant-a",
      "actor-1",
      { name: "Duplicate Name" },
      "idem-f75-1",
    );
    expect(replay.replayed).toBe(true);
    expect(replay.record.id).toBe(created.record.id);

    // Tenant isolation
    expect(service.getServer("tenant-b", created.record.id)).toBeNull();
    expect(service.listServers("tenant-b")).toEqual([]);
    expect(service.listServers("tenant-a")).toHaveLength(1);

    // Optimistic lock update
    const updated = service.updateServer(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        name: "Primary MCP Server v2",
        status: "paused",
        expectedVersion: 1,
      },
    );
    expect(updated.version).toBe(2);
    expect(updated.name).toBe("Primary MCP Server v2");
    expect(updated.status).toBe("paused");

    expect(() =>
      service.updateServer("tenant-a", "actor-1", created.record.id, {
        name: "Stale Update",
        expectedVersion: 1,
      }),
    ).toThrow(OptimisticLockError);

    expect(service.deleteServer("tenant-b", "actor-2", created.record.id)).toBe(
      false,
    );
    expect(service.deleteServer("tenant-a", "actor-1", created.record.id)).toBe(
      true,
    );
    expect(service.getServer("tenant-a", created.record.id)).toBeNull();
  });

  it("scaffolds sandboxes under <5s SLA, enforces the 3-sandbox cap, and frees capacity on release", () => {
    const { record } = service.createServer("tenant-a", "actor-1", {
      name: "P3/P5 Builder MCP",
      previewBaseUrl: "https://preview.sandbox.local/",
    });

    clock += 10;
    const s1 = service.invokeTool("tenant-a", "actor-1", record.id, {
      toolName: "scaffold_app",
      agentId: "r08-frontend",
      templateName: "dashboard-v1",
      prompt: "Create analytics dashboard",
    });
    expect(s1.withinSla).toBe(true);
    expect(s1.latencyMs).toBeLessThan(5000);
    expect(s1.activeSandboxes).toBe(1);
    expect(s1.previewUrl).toContain("https://preview.sandbox.local/sandboxes/");
    expect(s1.previewUrl).toContain("?token=");
    expect(s1.sandbox?.signatureToken).toMatch(/^[0-9a-f]{64}$/);

    clock += 10;
    const s2 = service.invokeTool("tenant-a", "actor-1", record.id, {
      toolName: "scaffold_app",
      agentId: "r11-builder",
      templateName: "landing-v1",
    });
    expect(s2.activeSandboxes).toBe(2);

    clock += 10;
    const s3 = service.invokeTool("tenant-a", "actor-1", record.id, {
      toolName: "scaffold_app",
      agentId: "p3-agent",
      templateName: "settings-v1",
    });
    expect(s3.activeSandboxes).toBe(3);

    // 4th sandbox must be rejected with SandboxQuotaExceededError and logged as failed
    clock += 10;
    expect(() =>
      service.invokeTool("tenant-a", "actor-1", record.id, {
        toolName: "scaffold_app",
        agentId: "p5-agent",
      }),
    ).toThrow(SandboxQuotaExceededError);

    // Release one sandbox to free capacity
    clock += 10;
    const released = service.invokeTool("tenant-a", "actor-1", record.id, {
      toolName: "release_sandbox",
      agentId: "r11-builder",
      sandboxId: s2.sandbox?.sandboxId,
    });
    expect(released.releasedSandboxId).toBe(s2.sandbox?.sandboxId);
    expect(released.activeSandboxes).toBe(2);

    // New scaffold now succeeds
    clock += 10;
    const s4 = service.invokeTool("tenant-a", "actor-1", record.id, {
      toolName: "scaffold_app",
      agentId: "p5-agent",
      templateName: "checkout-v1",
    });
    expect(s4.activeSandboxes).toBe(3);

    // preview_artifact & list_sandboxes
    clock += 10;
    const preview = service.invokeTool("tenant-a", "actor-1", record.id, {
      toolName: "preview_artifact",
      agentId: "p5-agent",
      sandboxId: s4.sandbox?.sandboxId,
    });
    expect(preview.previewUrl).toBe(s4.previewUrl);

    clock += 10;
    const listed = service.invokeTool("tenant-a", "actor-1", record.id, {
      toolName: "list_sandboxes",
      agentId: "r08-frontend",
    });
    expect(listed.sandboxes).toHaveLength(3);

    // Verify immutable invocation ledger recorded all 8 calls (including the 1 failed quota call)
    const invocations = service.listInvocations("tenant-a", record.id);
    expect(invocations).toHaveLength(8);
    expect(invocations.filter((row) => row.succeeded === 0)).toHaveLength(1);
    expect(invocations.filter((row) => row.succeeded === 1)).toHaveLength(7);
    expect(service.listInvocations("tenant-b", record.id)).toEqual([]);
  });

  it("rejects unauthorized agents with AgentAccessDeniedError and records failure", () => {
    const { record } = service.createServer("tenant-a", "actor-1", {
      name: "Restricted MCP Server",
    });

    expect(() =>
      service.invokeTool("tenant-a", "actor-1", record.id, {
        toolName: "list_sandboxes",
        agentId: "external-untrusted-agent",
      }),
    ).toThrow(AgentAccessDeniedError);

    const invocations = service.listInvocations("tenant-a", record.id);
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.succeeded).toBe(0);
    expect(invocations[0]?.agentId).toBe("external-untrusted-agent");
  });
});
