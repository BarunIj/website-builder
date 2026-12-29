import * as schema from "../../src/db/prod_schema";
import {
  DrizzleAutonomousAgentStepRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  type AutonomousAgentStepRow,
  type FeatureStateRow,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  sha256Checksum,
  TenantCircuitBreaker,
  type CloudEventEnvelope,
} from "../../src/server/prod/runtime_primitives";
import {
  AgentStepBudgetExceededError,
  assertStepTransitionAllowed,
  computePolicyScore,
  computeStepDigestSha256,
  GENESIS_STEP_SHA256,
  InvalidAgentPhaseTransitionError,
  measureSpinUpSla,
} from "./self_optimizing_autonomous_domain_agent_v2_adapter";
import {
  AgentRunCreateSchema,
  AgentRunPatchSchema,
  ExecuteAgentStepSchema,
  F35_CLOUD_EVENT_TYPE,
  F35_CONTRACT,
  F35_FEATURE_ID,
  type AgentPolicyMode,
  type AgentStepPhase,
} from "./self_optimizing_autonomous_domain_agent_v2_schema";

export { AgentStepBudgetExceededError, InvalidAgentPhaseTransitionError };

export class AgentRunNotFoundError extends Error {
  readonly code = "AGENT_RUN_NOT_FOUND";
  constructor(public readonly runId: string) {
    super(`Autonomous agent run not found: ${runId}`);
    this.name = "AgentRunNotFoundError";
  }
}

interface StoredAgentRunPayload {
  featureId: string;
  contract: string;
  actorId: string;
  goal: string;
  domain: string;
  maxSteps: number;
  budgetTokenLimit: number;
  policyMode: AgentPolicyMode;
  policyScoreBps?: number;
  stepsExecuted?: number;
}

export class SelfOptimizingAutonomousDomainAgentV2Service {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly stepRepo: DrizzleAutonomousAgentStepRepository;
  private readonly usageLedger: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;

  constructor(params: { db: ProdDb; circuitBreaker?: TenantCircuitBreaker }) {
    this.repo = new DrizzleFeatureStateRepository(
      params.db,
      schema.websiteBuilderAutonomousAgentRunsF35,
    );
    this.stepRepo = new DrizzleAutonomousAgentStepRepository(params.db);
    this.usageLedger = new DrizzleUsageLedgerRepository(params.db);
    this.circuitBreaker = params.circuitBreaker ?? new TenantCircuitBreaker();
  }

  createRun(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: unknown,
  ): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
  } {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error("CIRCUIT_BREAKER_OPEN");
    }

    const parsed = AgentRunCreateSchema.parse(rawInput);
    const { result: created, durationMs } = measureSpinUpSla(() =>
      this.repo.create({
        tenantId,
        idempotencyKey,
        status: "active",
        payload: {
          featureId: F35_FEATURE_ID,
          contract: F35_CONTRACT,
          actorId,
          ...parsed,
          policyScoreBps: 0,
          stepsExecuted: 0,
        },
      }),
    );

    const { row, deduplicated } = created;
    this.usageLedger.record({
      tenantId,
      actorId,
      featureId: F35_FEATURE_ID,
      operation: "agent.run.create",
      units: 1,
      latencyMs: Math.round(durationMs),
      statusCode: deduplicated ? 200 : 201,
    });
    this.circuitBreaker.recordSuccess(tenantId);

    const event = buildCloudEvent({
      type: F35_CLOUD_EVENT_TYPE,
      source: `/tenants/${tenantId}/ai/autonomous-v2`,
      subject: row.id,
      data: {
        action: "agent_run.created",
        runId: row.id,
        domain: parsed.domain,
        policyMode: parsed.policyMode,
        maxSteps: parsed.maxSteps,
        deduplicated,
        payloadSha256: sha256Checksum(parsed),
      },
    });

    return { row, deduplicated, event };
  }

  listRuns(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.repo.listByTenant(tenantId, limit);
  }

  getRun(tenantId: string, id: string): FeatureStateRow | null {
    return this.repo.findById(tenantId, id);
  }

  updateRun(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): { row: FeatureStateRow; event: CloudEventEnvelope } {
    const parsed = AgentRunPatchSchema.parse(rawInput);
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      throw new AgentRunNotFoundError(id);
    }

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
    });

    if (!updated) {
      throw new OptimisticLockError(parsed.expectedVersion, existing.version);
    }

    this.usageLedger.record({
      tenantId,
      actorId,
      featureId: F35_FEATURE_ID,
      operation: "agent.run.update",
      units: 1,
      latencyMs: 0,
      statusCode: 200,
    });

    const event = buildCloudEvent({
      type: F35_CLOUD_EVENT_TYPE,
      source: `/tenants/${tenantId}/ai/autonomous-v2`,
      subject: updated.id,
      data: {
        action: "agent_run.updated",
        runId: updated.id,
        status: updated.status,
        version: updated.version,
      },
    });

    return { row: updated, event };
  }

  softDeleteRun(
    tenantId: string,
    actorId: string,
    id: string,
  ): { deleted: boolean } {
    const deleted = this.repo.softDelete({ tenantId, id });
    if (deleted) {
      this.usageLedger.record({
        tenantId,
        actorId,
        featureId: F35_FEATURE_ID,
        operation: "agent.run.delete",
        units: 1,
        latencyMs: 0,
        statusCode: 200,
      });
    }
    return { deleted };
  }

  appendStep(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
  ): {
    step: AutonomousAgentStepRow;
    policyScoreBps: number;
    remainingSteps: number;
    event: CloudEventEnvelope;
  } {
    const started = performance.now();
    const parsed = ExecuteAgentStepSchema.parse(rawInput);

    const runRow = this.repo.findById(tenantId, parsed.runId);
    if (!runRow) {
      throw new AgentRunNotFoundError(parsed.runId);
    }

    const runPayload = JSON.parse(runRow.payloadJson) as StoredAgentRunPayload;
    const existingSteps = this.stepRepo.listByRun(tenantId, parsed.runId);
    const previousStep =
      existingSteps.length > 0 ? existingSteps[existingSteps.length - 1] : null;

    const remainingSteps = assertStepTransitionAllowed({
      runId: parsed.runId,
      policyMode: runPayload.policyMode,
      previousPhase:
        (previousStep?.phase as AgentStepPhase | undefined) ?? null,
      nextPhase: parsed.phase,
      currentSteps: existingSteps.length,
      maxSteps: runPayload.maxSteps,
    });

    const stepNum = existingSteps.length + 1;
    const prevStepSha256 = previousStep?.stepSha256 ?? GENESIS_STEP_SHA256;
    const stepSha256 = computeStepDigestSha256({
      tenantId,
      runId: parsed.runId,
      stepNum,
      phase: parsed.phase,
      actionName: parsed.actionName,
      observation: parsed.observation,
      rewardBps: parsed.rewardBps,
      prevStepSha256,
    });

    const durationMs = Math.max(0, Math.round(performance.now() - started));
    const step = this.stepRepo.append({
      tenantId,
      runId: parsed.runId,
      stepNum,
      phase: parsed.phase,
      actionName: parsed.actionName,
      observation: parsed.observation,
      rewardBps: parsed.rewardBps,
      durationMs,
      stepSha256,
    });

    const allRewards = [
      ...existingSteps.map((s) => s.rewardBps),
      parsed.rewardBps,
    ];
    const policyScoreBps = computePolicyScore(allRewards);

    this.usageLedger.record({
      tenantId,
      actorId,
      featureId: F35_FEATURE_ID,
      operation: "agent.step.append",
      units: 1,
      latencyMs: durationMs,
      statusCode: 201,
    });

    const event = buildCloudEvent({
      type: F35_CLOUD_EVENT_TYPE,
      source: `/tenants/${tenantId}/ai/autonomous-v2/runs/${parsed.runId}`,
      subject: step.id,
      data: {
        action: "agent_step.appended",
        runId: parsed.runId,
        stepId: step.id,
        stepNum,
        phase: parsed.phase,
        rewardBps: parsed.rewardBps,
        policyScoreBps,
        remainingSteps,
        stepSha256,
        checksum: sha256Checksum({
          stepId: step.id,
          stepSha256,
          policyScoreBps,
        }),
      },
    });

    return { step, policyScoreBps, remainingSteps, event };
  }

  listSteps(
    tenantId: string,
    runId: string,
    limit = 500,
  ): AutonomousAgentStepRow[] {
    return this.stepRepo.listByRun(tenantId, runId, limit);
  }
}
