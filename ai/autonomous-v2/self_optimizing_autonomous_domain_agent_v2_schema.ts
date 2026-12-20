import { z } from "zod";

export const F35_FEATURE_ID = "R36-F35";
export const F35_CONTRACT = "internal.core.v1";
export const F35_CLOUD_EVENT_TYPE =
  "com.atelier.r36.self_optimizing_autonomous_domain_agent_v2.v1";

export const AgentPolicyModeSchema = z.enum(["bounded-react", "plan-execute"]);
export type AgentPolicyMode = z.infer<typeof AgentPolicyModeSchema>;

export const AgentRunStatusSchema = z.enum([
  "active",
  "paused",
  "archived",
  "completed",
]);
export type AgentRunStatus = z.infer<typeof AgentRunStatusSchema>;

export const AgentStepPhaseSchema = z.enum([
  "plan",
  "act",
  "observe",
  "reflect",
]);
export type AgentStepPhase = z.infer<typeof AgentStepPhaseSchema>;

export const AgentRunCreateSchema = z.object({
  goal: z.string().trim().min(1).max(2000),
  domain: z.string().trim().min(1).max(255),
  maxSteps: z.number().int().min(1).max(20).default(6),
  budgetTokenLimit: z.number().int().min(100).default(8000),
  policyMode: AgentPolicyModeSchema.default("bounded-react"),
});
export type AgentRunCreateInput = z.infer<typeof AgentRunCreateSchema>;

export const AgentRunPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: AgentRunStatusSchema.optional(),
});
export type AgentRunPatchInput = z.infer<typeof AgentRunPatchSchema>;

export const ExecuteAgentStepSchema = z.object({
  runId: z.string().trim().min(1),
  phase: AgentStepPhaseSchema,
  actionName: z.string().trim().min(1).max(255),
  observation: z.record(z.string(), z.unknown()),
  rewardBps: z.number().int().min(-10000).max(10000),
});
export type ExecuteAgentStepInput = z.infer<typeof ExecuteAgentStepSchema>;
