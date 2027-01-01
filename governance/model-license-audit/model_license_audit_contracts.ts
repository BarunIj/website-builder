import { z } from "zod";

export const MODEL_REGISTRY_STATUSES = [
  "active",
  "paused",
  "archived",
] as const;
export type ModelRegistryStatus = (typeof MODEL_REGISTRY_STATUSES)[number];

export const DEPLOYMENT_COMBOS = [
  "budget_l4",
  "balanced_l40s",
  "enterprise_h100",
] as const;
export type DeploymentCombo = (typeof DEPLOYMENT_COMBOS)[number];

export const AUDIT_VERDICTS = ["approved", "quarantined"] as const;
export type AuditVerdict = (typeof AUDIT_VERDICTS)[number];

export interface ComputeComboSpec {
  readonly id: DeploymentCombo;
  readonly hourlyRateUsd: number;
  readonly estimatedBuildUsd: number;
  readonly description: string;
}

export const COMPUTE_COMBOS: Record<DeploymentCombo, ComputeComboSpec> = {
  budget_l4: {
    id: "budget_l4",
    hourlyRateUsd: 0.69,
    estimatedBuildUsd: 0.02,
    description: "NVIDIA L4 ($0.69/hr, estimated $0.02/build)",
  },
  balanced_l40s: {
    id: "balanced_l40s",
    hourlyRateUsd: 1.09,
    estimatedBuildUsd: 0.035,
    description: "NVIDIA L40S ($1.09/hr, estimated $0.035/build)",
  },
  enterprise_h100: {
    id: "enterprise_h100",
    hourlyRateUsd: 2.89,
    estimatedBuildUsd: 0.08,
    description: "NVIDIA H100 ($2.89/hr, estimated $0.08/build)",
  },
};

export interface AllowlistedModelSpec {
  readonly modelId: string;
  readonly architecture: string;
  readonly license: "Apache-2.0";
  readonly role: string;
}

export const APACHE_2_ALLOWLIST: readonly AllowlistedModelSpec[] = [
  {
    modelId: "Qwen3-Coder-30B-A3B-Instruct",
    architecture: "MoE 30.5B/3.3B active",
    license: "Apache-2.0",
    role: "primary full-stack builder",
  },
  {
    modelId: "Qwen3-Coder-480B-A35B-Instruct",
    architecture: "MoE 480B/35B active",
    license: "Apache-2.0",
    role: "escalation/teacher",
  },
  {
    modelId: "Qwen3.5-4B",
    architecture: "SLM 4B",
    license: "Apache-2.0",
    role: "AST patch SLM",
  },
  {
    modelId: "Qwen3-VL-8B",
    architecture: "VLM 8B",
    license: "Apache-2.0",
    role: "screenshot-to-app",
  },
  {
    modelId: "Qwen3-Embedding-0.6B",
    architecture: "596M",
    license: "Apache-2.0",
    role: "repo/AST RAG",
  },
] as const;

export interface QuarantinedModelRule {
  readonly modelId: string;
  readonly matchPatterns: readonly string[];
  readonly reason: string;
  readonly maasTrigger: boolean;
  readonly euRestriction: boolean;
}

export const QUARANTINED_BLOCKLIST: readonly QuarantinedModelRule[] = [
  {
    modelId: "Qwen3.8-Max",
    matchPatterns: ["qwen3.8-max"],
    reason: "Quarantined due to MaaS clauses in model license",
    maasTrigger: true,
    euRestriction: false,
  },
  {
    modelId: "Qwen3.8-Flash-Next",
    matchPatterns: ["qwen3.8-flash-next"],
    reason: "Quarantined due to MaaS clauses in model license",
    maasTrigger: true,
    euRestriction: false,
  },
  {
    modelId: "Kimi K3.1 Pro",
    matchPatterns: ["kimi k3.1 pro", "kimi-k3.1-pro"],
    reason: "Quarantined due to $20M MaaS trigger clause",
    maasTrigger: true,
    euRestriction: false,
  },
  {
    modelId: "Llama 4 multimodal",
    matchPatterns: ["llama 4 multimodal", "llama-4-multimodal", "llama 4"],
    reason: "Quarantined due to EU restriction in model license",
    maasTrigger: false,
    euRestriction: true,
  },
] as const;

export const CreateModelRegistryConfigSchema = z.object({
  name: z.string().trim().min(1).max(160),
  allowedLicenses: z
    .array(z.string().trim().min(1).max(80))
    .min(1)
    .default(["Apache-2.0", "MIT"]),
  deploymentCombo: z.enum(DEPLOYMENT_COMBOS).default("balanced_l40s"),
  enforceEuCompliance: z.boolean().default(true),
  blockMaasTriggers: z.boolean().default(true),
});

export type CreateModelRegistryConfigInput = z.input<
  typeof CreateModelRegistryConfigSchema
>;
export type ParsedCreateModelRegistryConfigInput = z.output<
  typeof CreateModelRegistryConfigSchema
>;

export const UpdateModelRegistryConfigSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  allowedLicenses: z.array(z.string().trim().min(1).max(80)).min(1).optional(),
  deploymentCombo: z.enum(DEPLOYMENT_COMBOS).optional(),
  enforceEuCompliance: z.boolean().optional(),
  blockMaasTriggers: z.boolean().optional(),
  status: z.enum(MODEL_REGISTRY_STATUSES).optional(),
  expectedVersion: z.number().int().min(1).optional(),
});

export type UpdateModelRegistryConfigInput = z.input<
  typeof UpdateModelRegistryConfigSchema
>;
export type ParsedUpdateModelRegistryConfigInput = z.output<
  typeof UpdateModelRegistryConfigSchema
>;

export const AuditModelSchema = z.object({
  modelId: z.string().trim().min(1).max(160),
  weightLicense: z.string().trim().min(1).max(80),
  hasMaasClause: z.boolean().default(false),
  hasEuRestriction: z.boolean().default(false),
  vramGb: z.number().min(0).max(1024).default(24),
  buildsPerMonth: z.number().int().min(1).max(1_000_000).default(100),
});

export type AuditModelInput = z.input<typeof AuditModelSchema>;
export type ParsedAuditModelInput = z.output<typeof AuditModelSchema>;

export interface ModelRegistryConfigPayload {
  name: string;
  allowedLicenses: string[];
  deploymentCombo: DeploymentCombo;
  enforceEuCompliance: boolean;
  blockMaasTriggers: boolean;
}

export interface ModelRegistryConfigRecord {
  id: string;
  tenantId: string;
  name: string;
  status: ModelRegistryStatus;
  version: number;
  config: ModelRegistryConfigPayload;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ModelLicenseAuditRecord {
  id: string;
  tenantId: string;
  registryId: string;
  modelId: string;
  weightLicense: string;
  verdict: AuditVerdict;
  quarantined: boolean;
  reasons: string[];
  hasMaasClause: boolean;
  hasEuRestriction: boolean;
  vramGb: number;
  buildsPerMonth: number;
  deploymentCombo: DeploymentCombo;
  estimatedBuildUsd: number;
  estimatedMonthlyUsd: number;
  auditSha256: string;
  auditedBy: string;
  createdAt: Date;
}

export interface AuditModelResult {
  audit: ModelLicenseAuditRecord;
  verdict: AuditVerdict;
  quarantined: boolean;
  reasons: string[];
  estimatedBuildUsd: number;
  estimatedMonthlyUsd: number;
  deploymentCombo: DeploymentCombo;
  auditSha256: string;
  latencyMs: number;
}

export class ModelLicenseAuditNotFoundError extends Error {
  public readonly code = "MODEL_LICENSE_AUDIT_NOT_FOUND" as const;
  public readonly statusCode = 404 as const;

  constructor(message = "Model license registry config not found") {
    super(message);
    this.name = "ModelLicenseAuditNotFoundError";
  }
}

export class ModelLicenseAuditValidationError extends Error {
  public readonly code = "MODEL_LICENSE_AUDIT_VALIDATION_ERROR" as const;
  public readonly statusCode = 400 as const;

  constructor(message: string) {
    super(message);
    this.name = "ModelLicenseAuditValidationError";
  }
}
