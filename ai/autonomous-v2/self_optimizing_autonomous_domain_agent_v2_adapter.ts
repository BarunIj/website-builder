import crypto from "node:crypto";
import { canonicalJson } from "../../src/server/prod/runtime_primitives";
import type {
  AgentPolicyMode,
  AgentStepPhase,
} from "./self_optimizing_autonomous_domain_agent_v2_schema";

export const GENESIS_STEP_SHA256 = "0".repeat(64);
export const SPIN_UP_SLA_MS = 1500;

export class AgentStepBudgetExceededError extends Error {
  readonly code = "STEP_BUDGET_EXCEEDED";
  constructor(
    public readonly runId: string,
    public readonly currentSteps: number,
    public readonly maxSteps: number,
  ) {
    super(
      `Agent step budget exceeded for run ${runId}: ${currentSteps}/${maxSteps} steps already executed.`,
    );
    this.name = "AgentStepBudgetExceededError";
  }
}

export class InvalidAgentPhaseTransitionError extends Error {
  readonly code = "INVALID_PHASE_TRANSITION";
  constructor(
    public readonly policyMode: AgentPolicyMode,
    public readonly previousPhase: AgentStepPhase | null,
    public readonly nextPhase: AgentStepPhase,
  ) {
    super(
      `Invalid phase transition for policyMode=${policyMode}: ${previousPhase ?? "START"} -> ${nextPhase}.`,
    );
    this.name = "InvalidAgentPhaseTransitionError";
  }
}

const ALLOWED_TRANSITIONS: Record<
  AgentPolicyMode,
  Record<AgentStepPhase, readonly AgentStepPhase[]>
> = {
  "bounded-react": {
    plan: ["act", "reflect"],
    act: ["observe", "act"],
    observe: ["reflect", "act", "plan"],
    reflect: ["plan", "act"],
  },
  "plan-execute": {
    plan: ["plan", "act"],
    act: ["act", "observe"],
    observe: ["act", "reflect", "plan"],
    reflect: ["plan", "act"],
  },
};

export interface StepTransitionValidation {
  allowed: boolean;
  remainingSteps: number;
  reason?: string;
}

export function validateStepTransition(params: {
  policyMode: AgentPolicyMode;
  previousPhase: AgentStepPhase | null;
  nextPhase: AgentStepPhase;
  currentSteps: number;
  maxSteps: number;
}): StepTransitionValidation {
  if (params.currentSteps >= params.maxSteps) {
    return {
      allowed: false,
      remainingSteps: 0,
      reason: `Step budget exceeded (${params.currentSteps}/${params.maxSteps}).`,
    };
  }

  if (params.previousPhase === null) {
    if (params.nextPhase === "plan" || params.nextPhase === "act") {
      return {
        allowed: true,
        remainingSteps: Math.max(
          0,
          params.maxSteps - (params.currentSteps + 1),
        ),
      };
    }
    return {
      allowed: false,
      remainingSteps: Math.max(0, params.maxSteps - params.currentSteps),
      reason: `Initial phase must be "plan" or "act", received "${params.nextPhase}".`,
    };
  }

  const allowedNext =
    ALLOWED_TRANSITIONS[params.policyMode][params.previousPhase];
  if (!allowedNext.includes(params.nextPhase)) {
    return {
      allowed: false,
      remainingSteps: Math.max(0, params.maxSteps - params.currentSteps),
      reason: `Transition ${params.previousPhase} -> ${params.nextPhase} is not permitted in ${params.policyMode}.`,
    };
  }

  return {
    allowed: true,
    remainingSteps: Math.max(0, params.maxSteps - (params.currentSteps + 1)),
  };
}

export function assertStepTransitionAllowed(params: {
  runId: string;
  policyMode: AgentPolicyMode;
  previousPhase: AgentStepPhase | null;
  nextPhase: AgentStepPhase;
  currentSteps: number;
  maxSteps: number;
}): number {
  if (params.currentSteps >= params.maxSteps) {
    throw new AgentStepBudgetExceededError(
      params.runId,
      params.currentSteps,
      params.maxSteps,
    );
  }

  const check = validateStepTransition(params);
  if (!check.allowed) {
    throw new InvalidAgentPhaseTransitionError(
      params.policyMode,
      params.previousPhase,
      params.nextPhase,
    );
  }
  return check.remainingSteps;
}

/**
 * Cumulative reward moving-average optimizer.
 * Computes a recency-weighted exponential moving average clamped to [-10000, 10000] bps.
 */
export function computePolicyScore(
  rewardsBps: readonly number[],
  alpha = 0.5,
): number {
  if (rewardsBps.length === 0) {
    return 0;
  }
  const smoothing = Math.min(1, Math.max(0.01, alpha));
  let ema = rewardsBps[0];
  for (let i = 1; i < rewardsBps.length; i += 1) {
    ema = ema * (1 - smoothing) + rewardsBps[i] * smoothing;
  }
  return Math.max(-10000, Math.min(10000, Math.round(ema)));
}

export interface PolicyScoreDetails {
  policyScoreBps: number;
  sampleCount: number;
  cumulativeRewardBps: number;
  meanRewardBps: number;
  trend: "improving" | "declining" | "stable";
}

export function computePolicyScoreDetails(
  rewardsBps: readonly number[],
  alpha = 0.5,
): PolicyScoreDetails {
  if (rewardsBps.length === 0) {
    return {
      policyScoreBps: 0,
      sampleCount: 0,
      cumulativeRewardBps: 0,
      meanRewardBps: 0,
      trend: "stable",
    };
  }
  const cumulativeRewardBps = rewardsBps.reduce((sum, r) => sum + r, 0);
  const meanRewardBps = Math.round(cumulativeRewardBps / rewardsBps.length);
  const policyScoreBps = computePolicyScore(rewardsBps, alpha);
  let trend: PolicyScoreDetails["trend"] = "stable";
  if (rewardsBps.length >= 2) {
    const prev = rewardsBps[rewardsBps.length - 2];
    const last = rewardsBps[rewardsBps.length - 1];
    if (last > prev) trend = "improving";
    else if (last < prev) trend = "declining";
  }
  return {
    policyScoreBps,
    sampleCount: rewardsBps.length,
    cumulativeRewardBps,
    meanRewardBps,
    trend,
  };
}

export interface StepDigestInput {
  tenantId: string;
  runId: string;
  stepNum: number;
  phase: AgentStepPhase | string;
  actionName: string;
  observation: Record<string, unknown>;
  rewardBps: number;
  prevStepSha256: string;
}

/**
 * Computes a real SHA-256 tamper-evident step digest chained from prevStepSha256.
 */
export function computeStepDigestSha256(input: StepDigestInput): string {
  const material = canonicalJson({
    tenantId: input.tenantId,
    runId: input.runId,
    stepNum: input.stepNum,
    phase: input.phase,
    actionName: input.actionName,
    observation: input.observation,
    rewardBps: input.rewardBps,
    prevStepSha256: input.prevStepSha256,
  });
  return crypto.createHash("sha256").update(material, "utf8").digest("hex");
}

export interface DigestChainVerificationResult {
  valid: boolean;
  checkedSteps: number;
  brokenAtStepNum: number | null;
}

export function verifyStepDigestChain(
  steps: ReadonlyArray<{
    tenantId: string;
    runId: string;
    stepNum: number;
    phase: string;
    actionName: string;
    observationJson: string;
    rewardBps: number;
    stepSha256: string;
  }>,
): DigestChainVerificationResult {
  let prevStepSha256 = GENESIS_STEP_SHA256;
  for (const step of steps) {
    let observation: Record<string, unknown>;
    try {
      observation = JSON.parse(step.observationJson) as Record<string, unknown>;
    } catch {
      return {
        valid: false,
        checkedSteps: step.stepNum,
        brokenAtStepNum: step.stepNum,
      };
    }
    const expected = computeStepDigestSha256({
      tenantId: step.tenantId,
      runId: step.runId,
      stepNum: step.stepNum,
      phase: step.phase,
      actionName: step.actionName,
      observation,
      rewardBps: step.rewardBps,
      prevStepSha256,
    });
    if (expected !== step.stepSha256) {
      return {
        valid: false,
        checkedSteps: step.stepNum,
        brokenAtStepNum: step.stepNum,
      };
    }
    prevStepSha256 = step.stepSha256;
  }
  return {
    valid: true,
    checkedSteps: steps.length,
    brokenAtStepNum: null,
  };
}

export interface SlaMeasurementResult<T> {
  result: T;
  durationMs: number;
  slaLimitMs: number;
  withinSla: boolean;
}

export function measureSpinUpSla<T>(
  operation: () => T,
  slaLimitMs = SPIN_UP_SLA_MS,
): SlaMeasurementResult<T> {
  const started = performance.now();
  const result = operation();
  const durationMs = Math.max(
    0,
    Number((performance.now() - started).toFixed(3)),
  );
  return {
    result,
    durationMs,
    slaLimitMs,
    withinSla: durationMs < slaLimitMs,
  };
}
