import { beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  AgentStepBudgetExceededError,
  computePolicyScore,
  computePolicyScoreDetails,
  computeStepDigestSha256,
  GENESIS_STEP_SHA256,
  measureSpinUpSla,
  SPIN_UP_SLA_MS,
  validateStepTransition,
  verifyStepDigestChain,
} from "./self_optimizing_autonomous_domain_agent_v2_adapter";
import {
  F35_CLOUD_EVENT_TYPE,
  F35_CONTRACT,
  F35_FEATURE_ID,
} from "./self_optimizing_autonomous_domain_agent_v2_schema";
import {
  AgentRunNotFoundError,
  SelfOptimizingAutonomousDomainAgentV2Service,
} from "./self_optimizing_autonomous_domain_agent_v2_service";

describe("R36-F35 Self-Optimizing Autonomous Domain Agent v2", () => {
  let db: ProdDb;
  let service: SelfOptimizingAutonomousDomainAgentV2Service;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new SelfOptimizingAutonomousDomainAgentV2Service({ db });
  });

  it("supports full CRUD lifecycle for autonomous agent runs", () => {
    const created = service.createRun("tenant-a", "actor-1", "idem-crud-1", {
      goal: "Optimize checkout conversion",
      domain: "ecommerce",
      maxSteps: 6,
      budgetTokenLimit: 12000,
      policyMode: "bounded-react",
    });

    expect(created.deduplicated).toBe(false);
    expect(created.row.status).toBe("active");
    expect(created.row.version).toBe(1);
    expect(created.event.type).toBe(F35_CLOUD_EVENT_TYPE);

    const payload = JSON.parse(created.row.payloadJson) as Record<
      string,
      unknown
    >;
    expect(payload.featureId).toBe(F35_FEATURE_ID);
    expect(payload.contract).toBe(F35_CONTRACT);
    expect(payload.goal).toBe("Optimize checkout conversion");

    const listed = service.listRuns("tenant-a");
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(created.row.id);

    const fetched = service.getRun("tenant-a", created.row.id);
    expect(fetched?.id).toBe(created.row.id);

    const updated = service.updateRun("tenant-a", "actor-1", created.row.id, {
      expectedVersion: 1,
      status: "paused",
    });
    expect(updated.row.status).toBe("paused");
    expect(updated.row.version).toBe(2);

    const del = service.softDeleteRun("tenant-a", "actor-1", created.row.id);
    expect(del.deleted).toBe(true);
    expect(service.getRun("tenant-a", created.row.id)).toBeNull();
    expect(service.listRuns("tenant-a")).toHaveLength(0);
  });

  it("deduplicates run creation per tenant and idempotencyKey", () => {
    const first = service.createRun("tenant-a", "actor-1", "idem-dup", {
      goal: "Audit landing page SEO",
      domain: "marketing",
    });
    const second = service.createRun("tenant-a", "actor-1", "idem-dup", {
      goal: "Different goal ignored on replay",
      domain: "marketing",
    });
    const otherTenant = service.createRun("tenant-b", "actor-2", "idem-dup", {
      goal: "Audit landing page SEO",
      domain: "marketing",
    });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.row.id).toBe(first.row.id);
    expect(otherTenant.deduplicated).toBe(false);
    expect(otherTenant.row.id).not.toBe(first.row.id);
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const { row } = service.createRun("tenant-a", "actor-1", "idem-lock", {
      goal: "Tune pricing tiers",
      domain: "saas",
    });

    service.updateRun("tenant-a", "actor-1", row.id, {
      expectedVersion: 1,
      status: "paused",
    });

    expect(() =>
      service.updateRun("tenant-a", "actor-1", row.id, {
        expectedVersion: 1,
        status: "archived",
      }),
    ).toThrow(OptimisticLockError);
  });

  it("enforces maxSteps budget and throws AgentStepBudgetExceededError", () => {
    const { row } = service.createRun("tenant-a", "actor-1", "idem-budget", {
      goal: "Run bounded diagnostic",
      domain: "ops",
      maxSteps: 3,
      policyMode: "bounded-react",
    });

    const s1 = service.appendStep("tenant-a", "actor-1", {
      runId: row.id,
      phase: "plan",
      actionName: "draft_plan",
      observation: { planSize: 3 },
      rewardBps: 1000,
    });
    expect(s1.remainingSteps).toBe(2);

    const s2 = service.appendStep("tenant-a", "actor-1", {
      runId: row.id,
      phase: "act",
      actionName: "inspect_metrics",
      observation: { p95Ms: 120 },
      rewardBps: 2000,
    });
    expect(s2.remainingSteps).toBe(1);

    const s3 = service.appendStep("tenant-a", "actor-1", {
      runId: row.id,
      phase: "observe",
      actionName: "collect_result",
      observation: { status: "ok" },
      rewardBps: 3000,
    });
    expect(s3.remainingSteps).toBe(0);

    expect(() =>
      service.appendStep("tenant-a", "actor-1", {
        runId: row.id,
        phase: "reflect",
        actionName: "overflow_step",
        observation: {},
        rewardBps: 500,
      }),
    ).toThrow(AgentStepBudgetExceededError);

    expect(service.listSteps("tenant-a", row.id)).toHaveLength(3);
  });

  it("computes cumulative reward moving-average optimization scores", () => {
    expect(computePolicyScore([])).toBe(0);
    expect(computePolicyScore([500, 1500])).toBe(1000);
    expect(computePolicyScore([20000, 20000])).toBe(10000);
    expect(computePolicyScore([-20000, -20000])).toBe(-10000);

    const details = computePolicyScoreDetails([1000, 2000, 4000]);
    expect(details.sampleCount).toBe(3);
    expect(details.cumulativeRewardBps).toBe(7000);
    expect(details.trend).toBe("improving");

    const { row } = service.createRun("tenant-a", "actor-1", "idem-reward", {
      goal: "Maximize CTR",
      domain: "growth",
      maxSteps: 4,
    });

    const step1 = service.appendStep("tenant-a", "actor-1", {
      runId: row.id,
      phase: "plan",
      actionName: "hypothesize",
      observation: { variant: "A" },
      rewardBps: 1000,
    });
    expect(step1.policyScoreBps).toBe(1000);

    const step2 = service.appendStep("tenant-a", "actor-1", {
      runId: row.id,
      phase: "act",
      actionName: "deploy_variant",
      observation: { ctrBps: 450 },
      rewardBps: 3000,
    });
    expect(step2.policyScoreBps).toBe(2000);
  });

  it("chains real SHA-256 tamper-evident step digests", () => {
    const { row } = service.createRun("tenant-a", "actor-1", "idem-digest", {
      goal: "Verify chain integrity",
      domain: "security",
      maxSteps: 4,
    });

    const s1 = service.appendStep("tenant-a", "actor-1", {
      runId: row.id,
      phase: "plan",
      actionName: "init",
      observation: { ok: true },
      rewardBps: 500,
    });
    const s2 = service.appendStep("tenant-a", "actor-1", {
      runId: row.id,
      phase: "act",
      actionName: "scan",
      observation: { findings: 0 },
      rewardBps: 800,
    });

    expect(s1.step.stepSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(s2.step.stepSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(s1.step.stepSha256).toBe(
      computeStepDigestSha256({
        tenantId: "tenant-a",
        runId: row.id,
        stepNum: 1,
        phase: "plan",
        actionName: "init",
        observation: { ok: true },
        rewardBps: 500,
        prevStepSha256: GENESIS_STEP_SHA256,
      }),
    );

    const steps = service.listSteps("tenant-a", row.id);
    expect(verifyStepDigestChain(steps)).toEqual({
      valid: true,
      checkedSteps: 2,
      brokenAtStepNum: null,
    });

    const tampered = [
      steps[0],
      {
        ...steps[1],
        observationJson: JSON.stringify({ findings: 99 }),
      },
    ];
    expect(verifyStepDigestChain(tampered)).toEqual({
      valid: false,
      checkedSteps: 2,
      brokenAtStepNum: 2,
    });
  });

  it("validates bounded phase transitions and measures spin-up SLA < 1500ms", () => {
    expect(
      validateStepTransition({
        policyMode: "bounded-react",
        previousPhase: null,
        nextPhase: "observe",
        currentSteps: 0,
        maxSteps: 4,
      }).allowed,
    ).toBe(false);

    expect(
      validateStepTransition({
        policyMode: "plan-execute",
        previousPhase: "plan",
        nextPhase: "plan",
        currentSteps: 1,
        maxSteps: 4,
      }).allowed,
    ).toBe(true);

    const measured = measureSpinUpSla(() =>
      service.createRun("tenant-a", "actor-1", "idem-sla", {
        goal: "Fast spin up",
        domain: "platform",
      }),
    );
    expect(measured.slaLimitMs).toBe(SPIN_UP_SLA_MS);
    expect(measured.durationMs).toBeLessThan(SPIN_UP_SLA_MS);
    expect(measured.withinSla).toBe(true);
  });

  it("enforces strict cross-tenant isolation", () => {
    const { row } = service.createRun("tenant-a", "actor-1", "idem-iso", {
      goal: "Private tenant run",
      domain: "finance",
    });
    service.appendStep("tenant-a", "actor-1", {
      runId: row.id,
      phase: "plan",
      actionName: "confidential_plan",
      observation: { secret: "only-a" },
      rewardBps: 1000,
    });

    expect(service.getRun("tenant-b", row.id)).toBeNull();
    expect(service.listRuns("tenant-b")).toHaveLength(0);
    expect(service.listSteps("tenant-b", row.id)).toHaveLength(0);
    expect(service.softDeleteRun("tenant-b", "actor-2", row.id).deleted).toBe(
      false,
    );
    expect(() =>
      service.updateRun("tenant-b", "actor-2", row.id, {
        expectedVersion: 1,
        status: "archived",
      }),
    ).toThrow(AgentRunNotFoundError);
    expect(() =>
      service.appendStep("tenant-b", "actor-2", {
        runId: row.id,
        phase: "act",
        actionName: "cross_tenant_step",
        observation: {},
        rewardBps: 0,
      }),
    ).toThrow(AgentRunNotFoundError);
  });
});
