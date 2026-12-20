import crypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  type ProdDb,
  createProdSqliteDb,
} from "../../src/server/prod/db_repositories";
import { PRD_PLANNER_FEATURE_ID } from "./prd_spec_planner_contracts";
import {
  PrdCircuitBreakerOpenError,
  PrdGraphCycleError,
  PrdPlannerNotFoundError,
  PrdSpecPlannerService,
} from "./prd_spec_planner_service";

describe("PrdSpecPlannerService (R36-F62)", () => {
  let db: ProdDb;
  let now: number;
  let service: PrdSpecPlannerService;
  let usageRepo: DrizzleUsageLedgerRepository;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    now = 1_700_000_000_000;
    service = new PrdSpecPlannerService(db, () => now);
    usageRepo = new DrizzleUsageLedgerRepository(db);
  });

  it("supports full CRUD lifecycle and idempotency deduplication", () => {
    const created = service.createPlanner("tenant-a", "actor-1", {
      name: "SaaS Billing PRD",
      idempotencyKey: "idem-billing-1",
      description: "Initial billing planner",
      targetStack: "nextjs-drizzle-sqlite",
    });

    expect(created.tenantId).toBe("tenant-a");
    expect(created.version).toBe(1);
    expect(created.status).toBe("draft");
    expect(created.payload.name).toBe("SaaS Billing PRD");
    expect(created.payload.createdBy).toBe("actor-1");

    const deduped = service.createPlanner("tenant-a", "actor-1", {
      name: "SaaS Billing PRD Duplicate",
      idempotencyKey: "idem-billing-1",
    });
    expect(deduped.id).toBe(created.id);

    const fetched = service.getPlanner("tenant-a", created.id);
    expect(fetched?.id).toBe(created.id);

    const listed = service.listPlanners("tenant-a");
    expect(listed).toHaveLength(1);

    now += 1_000;
    const updated = service.updatePlanner("tenant-a", "actor-2", created.id, {
      expectedVersion: 1,
      name: "SaaS Billing PRD v2",
      status: "active",
    });
    expect(updated?.version).toBe(2);
    expect(updated?.status).toBe("active");
    expect(updated?.payload.name).toBe("SaaS Billing PRD v2");
    expect(updated?.payload.updatedBy).toBe("actor-2");
    expect(updated?.payload.createdBy).toBe("actor-1");
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const created = service.createPlanner("tenant-a", "actor-1", {
      name: "Lock Test Planner",
    });

    service.updatePlanner("tenant-a", "actor-1", created.id, {
      expectedVersion: 1,
      status: "active",
    });

    let caught: unknown;
    try {
      service.updatePlanner("tenant-a", "actor-1", created.id, {
        expectedVersion: 1,
        name: "Stale Write",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OptimisticLockError);
    expect((caught as OptimisticLockError).code).toBe("VERSION_CONFLICT");
    expect((caught as OptimisticLockError).expectedVersion).toBe(1);
    expect((caught as OptimisticLockError).actualVersion).toBe(2);
  });

  it("soft deletes planners and hides them from subsequent reads", () => {
    const created = service.createPlanner("tenant-a", "actor-1", {
      name: "Temp Planner",
    });

    expect(service.deletePlanner("tenant-a", "actor-1", created.id)).toBe(true);
    expect(service.getPlanner("tenant-a", created.id)).toBeNull();
    expect(service.listPlanners("tenant-a")).toHaveLength(0);
    expect(service.deletePlanner("tenant-a", "actor-1", created.id)).toBe(
      false,
    );
  });

  it("enforces strict cross-tenant isolation", () => {
    const plannerA = service.createPlanner("tenant-a", "actor-a", {
      name: "Tenant A Secret PRD",
    });

    const spec = service.generateSpec("tenant-a", "actor-a", plannerA.id, {
      prompt: "Build internal analytics",
      nodes: [{ id: "web", label: "Web UI", layer: "frontend" }],
      edges: [],
    });
    expect(spec.revision.tenantId).toBe("tenant-a");

    expect(service.getPlanner("tenant-b", plannerA.id)).toBeNull();
    expect(service.listPlanners("tenant-b")).toHaveLength(0);
    expect(
      service.updatePlanner("tenant-b", "actor-b", plannerA.id, {
        expectedVersion: 1,
        name: "Hijack",
      }),
    ).toBeNull();
    expect(service.deletePlanner("tenant-b", "actor-b", plannerA.id)).toBe(
      false,
    );
    expect(service.listRevisions("tenant-b", plannerA.id)).toHaveLength(0);
    expect(() =>
      service.generateSpec("tenant-b", "actor-b", plannerA.id, {
        prompt: "Unauthorized spec",
        nodes: [{ id: "x", label: "X", layer: "api" }],
        edges: [],
      }),
    ).toThrow(PrdPlannerNotFoundError);
  });

  it("rejects directed cycles and self-loops with PrdGraphCycleError", () => {
    const planner = service.createPlanner("tenant-a", "actor-1", {
      name: "Cycle Planner",
    });

    let multiCycleErr: unknown;
    try {
      service.generateSpec("tenant-a", "actor-1", planner.id, {
        prompt: "Create cyclic graph",
        nodes: [
          { id: "a", label: "Service A", layer: "service" },
          { id: "b", label: "Service B", layer: "service" },
          { id: "c", label: "Service C", layer: "service" },
        ],
        edges: [
          { from: "a", to: "b", relation: "calls" },
          { from: "b", to: "c", relation: "calls" },
          { from: "c", to: "a", relation: "depends_on" },
        ],
      });
    } catch (err) {
      multiCycleErr = err;
    }
    expect(multiCycleErr).toBeInstanceOf(PrdGraphCycleError);
    expect((multiCycleErr as PrdGraphCycleError).code).toBe("PRD_GRAPH_CYCLE");
    expect((multiCycleErr as PrdGraphCycleError).cyclePath).toEqual([
      "a",
      "b",
      "c",
      "a",
    ]);

    expect(() =>
      service.generateSpec("tenant-a", "actor-1", planner.id, {
        prompt: "Self loop",
        nodes: [{ id: "self", label: "Self", layer: "service" }],
        edges: [{ from: "self", to: "self", relation: "loops" }],
      }),
    ).toThrow(PrdGraphCycleError);
  });

  it("generates deterministic Markdown PRD for valid DAG and persists revision and usage ledgers", () => {
    const planner = service.createPlanner("tenant-a", "actor-1", {
      name: "Checkout Flow PRD",
      targetStack: "react-node-sqlite",
    });

    const input = {
      prompt: "Build a deterministic checkout flow with Stripe webhooks.",
      nodes: [
        { id: "db", label: "Orders DB", layer: "data" },
        { id: "api", label: "Checkout API", layer: "api" },
        { id: "ui", label: "Checkout UI", layer: "frontend" },
      ],
      edges: [
        { from: "ui", to: "api", relation: "submits" },
        { from: "api", to: "db", relation: "persists" },
      ],
      buildNow: false,
    };

    const run1 = service.generateSpec("tenant-a", "actor-1", planner.id, input);
    now += 500;
    const run2 = service.generateSpec("tenant-a", "actor-1", planner.id, input);

    expect(run1.markdown).toBe(run2.markdown);
    expect(run1.specSha256).toBe(run2.specSha256);
    expect(run1.specSha256).toBe(
      crypto.createHash("sha256").update(run1.markdown, "utf8").digest("hex"),
    );
    expect(run1.markdown).toContain("## Overview");
    expect(run1.markdown).toContain("## Goals");
    expect(run1.markdown).toContain("## Architecture Graph");
    expect(run1.markdown).toContain("## Implementation Steps");
    expect(run1.topologicalOrder).toEqual(["ui", "api", "db"]);
    expect(run1.buildPlanReady).toBe(false);
    expect(run1.estimatedRestartReductionPct).toBe(0);
    expect(run1.markdownBytes).toBe(Buffer.byteLength(run1.markdown, "utf8"));

    const revisions = service.listRevisions("tenant-a", planner.id);
    expect(revisions).toHaveLength(2);
    expect(revisions[0].specSha256).toBe(run1.specSha256);
    expect(revisions[0].buildNowTriggered).toBe(0);

    const ledgerEntries = usageRepo.listByTenant(
      "tenant-a",
      PRD_PLANNER_FEATURE_ID,
    );
    expect(ledgerEntries.length).toBeGreaterThanOrEqual(3);
  });

  it("supports buildNow escape hatch returning buildPlanReady and 40% restart reduction", () => {
    const planner = service.createPlanner("tenant-a", "actor-1", {
      name: "Fast-Track PRD",
    });

    const result = service.generateSpec("tenant-a", "actor-1", planner.id, {
      prompt: "Skip over-planning and build MVP landing page.",
      nodes: [
        { id: "ui", label: "Landing UI", layer: "frontend" },
        { id: "cms", label: "Content Store", layer: "data" },
      ],
      edges: [{ from: "ui", to: "cms", relation: "reads" }],
      buildNow: true,
    });

    expect(result.buildPlanReady).toBe(true);
    expect(result.estimatedRestartReductionPct).toBe(40);
    expect(result.revision.buildNowTriggered).toBe(1);
    expect(result.markdown).toContain("## Build Now");
  });

  it("opens per-tenant circuit breaker after 5 cycle failures and recovers after cooldown", () => {
    const plannerA = service.createPlanner("tenant-a", "actor-a", {
      name: "Breaker A",
    });
    const plannerB = service.createPlanner("tenant-b", "actor-b", {
      name: "Breaker B",
    });

    for (let i = 0; i < 5; i += 1) {
      expect(() =>
        service.generateSpec("tenant-a", "actor-a", plannerA.id, {
          prompt: "Bad cycle",
          nodes: [
            { id: "a", label: "A", layer: "service" },
            { id: "b", label: "B", layer: "service" },
          ],
          edges: [
            { from: "a", to: "b", relation: "calls" },
            { from: "b", to: "a", relation: "calls" },
          ],
        }),
      ).toThrow(PrdGraphCycleError);
    }

    expect(service.isCircuitBreakerOpen("tenant-a")).toBe(true);
    expect(service.isCircuitBreakerOpen("tenant-b")).toBe(false);

    expect(() =>
      service.generateSpec("tenant-a", "actor-a", plannerA.id, {
        prompt: "Blocked while open",
        nodes: [{ id: "ok", label: "OK", layer: "api" }],
        edges: [],
      }),
    ).toThrow(PrdCircuitBreakerOpenError);

    // Other tenant remains unaffected
    const tenantBResult = service.generateSpec(
      "tenant-b",
      "actor-b",
      plannerB.id,
      {
        prompt: "Tenant B unaffected",
        nodes: [{ id: "ok", label: "OK", layer: "api" }],
        edges: [],
      },
    );
    expect(tenantBResult.nodeCount).toBe(1);

    // Advance clock past 30s cooldown
    now += 31_000;
    expect(service.isCircuitBreakerOpen("tenant-a")).toBe(false);
    const recovered = service.generateSpec("tenant-a", "actor-a", plannerA.id, {
      prompt: "Recovered after cooldown",
      nodes: [{ id: "ok", label: "OK", layer: "api" }],
      edges: [],
    });
    expect(recovered.nodeCount).toBe(1);
  });
});
