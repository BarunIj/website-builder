import { z } from "zod";

export const AUTONOMOUS_NL_EXEC_FEATURE_ID = "R36-F80" as const;

export const DyadMcpToolSchema = z.enum([
  "scaffold_fullstack_app",
  "apply_ast_tagged_patch",
  "provision_neon_and_edge",
  "run_build_and_playwright_check",
  "deploy_cf_or_coolify",
]);
export type DyadMcpTool = z.infer<typeof DyadMcpToolSchema>;

export const TargetEnvSchema = z.enum(["local", "staging", "prod"]);
export type TargetEnv = z.infer<typeof TargetEnvSchema>;

export const PipelineStatusSchema = z.enum(["active", "paused", "archived"]);
export type PipelineStatus = z.infer<typeof PipelineStatusSchema>;

export const R38_GUARDRAIL_DEFAULTS = {
  astSurgicalPatchOnly: true,
  noHardcodedSecrets: true,
  requireGreenBuildPreDeploy: true,
  maxLlmUsdPerBuild: 1.5,
  requireHitlForProdDeploy: true,
} as const;

export const CreateAutonomousPipelineSchema = z.object({
  name: z.string().trim().min(1).max(160),
  targetEnv: TargetEnvSchema.default("staging"),
  astSurgicalPatchOnly: z
    .boolean()
    .default(R38_GUARDRAIL_DEFAULTS.astSurgicalPatchOnly),
  noHardcodedSecrets: z
    .boolean()
    .default(R38_GUARDRAIL_DEFAULTS.noHardcodedSecrets),
  requireGreenBuildPreDeploy: z
    .boolean()
    .default(R38_GUARDRAIL_DEFAULTS.requireGreenBuildPreDeploy),
  maxLlmUsdPerBuild: z
    .number()
    .min(0.05)
    .max(20)
    .default(R38_GUARDRAIL_DEFAULTS.maxLlmUsdPerBuild),
  requireHitlForProdDeploy: z
    .boolean()
    .default(R38_GUARDRAIL_DEFAULTS.requireHitlForProdDeploy),
});
export type CreateAutonomousPipelineInput = z.infer<
  typeof CreateAutonomousPipelineSchema
>;

export const UpdateAutonomousPipelineSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  targetEnv: TargetEnvSchema.optional(),
  astSurgicalPatchOnly: z.boolean().optional(),
  noHardcodedSecrets: z.boolean().optional(),
  requireGreenBuildPreDeploy: z.boolean().optional(),
  maxLlmUsdPerBuild: z.number().min(0.05).max(20).optional(),
  requireHitlForProdDeploy: z.boolean().optional(),
  status: PipelineStatusSchema.optional(),
  expectedVersion: z.number().int().positive(),
});
export type UpdateAutonomousPipelineInput = z.infer<
  typeof UpdateAutonomousPipelineSchema
>;

export const ExecuteNlToolSchema = z.object({
  prompt: z.string().trim().min(1).max(8000),
  mcpTool: DyadMcpToolSchema,
  estimatedLlmUsd: z.number().min(0).max(50).default(0.05),
  greenBuild: z.boolean().default(true),
  hitlApproved: z.boolean().default(false),
  patchPayload: z.string().max(100_000).optional(),
  isFullFileRewrite: z.boolean().default(false),
});
export type ExecuteNlToolInput = z.infer<typeof ExecuteNlToolSchema>;

export interface AutonomousPipelineConfig {
  name: string;
  targetEnv: TargetEnv;
  astSurgicalPatchOnly: boolean;
  noHardcodedSecrets: boolean;
  requireGreenBuildPreDeploy: boolean;
  maxLlmUsdPerBuild: number;
  requireHitlForProdDeploy: boolean;
}

export interface AutonomousPipelineRecord {
  id: string;
  tenantId: string;
  name: string;
  status: PipelineStatus;
  version: number;
  config: AutonomousPipelineConfig;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface AutonomousExecStepResult {
  runId: string;
  tenantId: string;
  pipelineId: string;
  actorId: string;
  mcpTool: DyadMcpTool;
  targetEnv: TargetEnv;
  estimatedLlmUsd: number;
  greenBuild: boolean;
  hitlApproved: boolean;
  rollbackRef: string;
  runSha256: string;
  status: "succeeded";
  executedAt: Date;
}

export class AutonomousNlExecNotFoundError extends Error {
  public readonly code = "AUTONOMOUS_NL_EXEC_NOT_FOUND" as const;
  public readonly statusCode = 404 as const;

  constructor(message = "Autonomous NL execution pipeline not found") {
    super(message);
    this.name = "AutonomousNlExecNotFoundError";
  }
}

export class AutonomousNlExecValidationError extends Error {
  public readonly code = "AUTONOMOUS_NL_EXEC_VALIDATION_ERROR" as const;
  public readonly statusCode = 400 as const;

  constructor(message: string) {
    super(message);
    this.name = "AutonomousNlExecValidationError";
  }
}

export class AutonomousNlExecBudgetError extends Error {
  public readonly code = "AUTONOMOUS_NL_EXEC_BUDGET_EXCEEDED" as const;
  public readonly statusCode = 429 as const;

  constructor(message: string) {
    super(message);
    this.name = "AutonomousNlExecBudgetError";
  }
}

export class AutonomousNlExecHitlRequiredError extends Error {
  public readonly code = "AUTONOMOUS_NL_EXEC_HITL_REQUIRED" as const;
  public readonly statusCode = 409 as const;

  constructor(message: string) {
    super(message);
    this.name = "AutonomousNlExecHitlRequiredError";
  }
}
