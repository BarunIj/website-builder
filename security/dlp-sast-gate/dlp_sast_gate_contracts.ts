import { z } from "zod";

export const DLP_RULE_VALUES = ["secrets", "pii", "private_keys"] as const;
export const SAST_RULESET_VALUES = [
  "owasp-top10",
  "xss",
  "sqli",
  "ssrf",
] as const;
export const GATE_STATUS_VALUES = ["active", "paused", "archived"] as const;

export type DlpSastGateStatus = (typeof GATE_STATUS_VALUES)[number];

export const CreateDlpSastGateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  blockOnCritical: z.boolean().default(true),
  dlpRules: z
    .array(z.string().trim().min(1).max(64))
    .min(1)
    .default(["secrets", "pii", "private_keys"]),
  sastRulesets: z
    .array(z.string().trim().min(1).max(64))
    .min(1)
    .default(["owasp-top10", "xss", "sqli", "ssrf"]),
  allowAutoExplainWaiver: z.boolean().default(true),
});

export type CreateDlpSastGateInput = z.infer<typeof CreateDlpSastGateSchema>;

export const UpdateDlpSastGateSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  blockOnCritical: z.boolean().optional(),
  dlpRules: z.array(z.string().trim().min(1).max(64)).min(1).optional(),
  sastRulesets: z.array(z.string().trim().min(1).max(64)).min(1).optional(),
  allowAutoExplainWaiver: z.boolean().optional(),
  status: z.enum(GATE_STATUS_VALUES).optional(),
  expectedVersion: z.number().int().positive(),
});

export type UpdateDlpSastGateInput = z.infer<typeof UpdateDlpSastGateSchema>;

export const SourceFileSchema = z.object({
  path: z.string().trim().min(1).max(500),
  content: z.string().max(500_000),
});

export const RunSastScanSchema = z.object({
  promptText: z.string().max(200_000).optional(),
  sourceFiles: z.array(SourceFileSchema).max(200).default([]),
  waiveFindingIds: z.array(z.string().trim().min(1).max(128)).optional(),
  waiverReason: z.string().trim().min(1).max(1000).optional(),
  simulateEngineOutage: z.boolean().optional(),
});

export type RunSastScanInput = z.infer<typeof RunSastScanSchema>;

export interface DlpSastGatePayload {
  name: string;
  blockOnCritical: boolean;
  dlpRules: string[];
  sastRulesets: string[];
  allowAutoExplainWaiver: boolean;
}

export type FindingSeverity = "critical" | "high";
export type FindingStage = "dlp" | "sast";
export type FindingCategory =
  | "secrets"
  | "private_keys"
  | "pii"
  | "xss"
  | "sqli"
  | "ssrf";

export interface SecurityFinding {
  id: string;
  stage: FindingStage;
  category: FindingCategory;
  ruleId: string;
  severity: FindingSeverity;
  filePath: string;
  line: number;
  snippet: string;
  autoExplanation: string;
  remediation: string;
  waived: boolean;
  waiverReason?: string;
}

export interface SastScanResult {
  scanId: string;
  gateId: string;
  scanStage: string;
  blocked: boolean;
  failClosed: boolean;
  criticalCount: number;
  highCount: number;
  unwaivedCriticalCount: number;
  waivedCount: number;
  findings: SecurityFinding[];
  scanSha256: string;
  latencyMs: number;
  createdAt: number;
}

export class DlpSastGateNotFoundError extends Error {
  readonly code = "DLP_SAST_GATE_NOT_FOUND";
  readonly statusCode = 404;

  constructor(gateId: string) {
    super(`DLP/SAST gate '${gateId}' was not found.`);
    this.name = "DlpSastGateNotFoundError";
  }
}

export class DlpSastGateValidationError extends Error {
  readonly code = "DLP_SAST_GATE_VALIDATION_ERROR";
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "DlpSastGateValidationError";
  }
}
