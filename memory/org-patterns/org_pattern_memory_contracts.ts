import { z } from "zod";

export const ORG_PATTERN_MEMORY_FEATURE_ID = "R36-F78" as const;

export const QUARTER_REGEX = /^\d{4}-Q[1-4]$/;

export const QuarterSchema = z
  .string()
  .trim()
  .regex(QUARTER_REGEX, "Quarter must match YYYY-Q[1-4] format");

export const OrgMemoryStatusSchema = z.enum(["active", "paused", "archived"]);
export type OrgMemoryStatus = z.infer<typeof OrgMemoryStatusSchema>;

export const CreateOrgMemoryConfigSchema = z.object({
  name: z.string().trim().min(1, "name is required").max(160),
  orgNamespace: z.string().trim().min(1).max(120).default("org-default"),
  currentQuarter: QuarterSchema.default("2026-Q4"),
  maxAgeQuarters: z.number().int().min(1).max(8).default(2),
  baselineBuildPassRate: z.number().min(0).max(100).default(60),
  enableR24HybridRag: z.boolean().default(true),
  enableR16TelemetryFeedback: z.boolean().default(true),
  enableR42MultiHop: z.boolean().default(true),
});

export type CreateOrgMemoryConfigInput = z.input<
  typeof CreateOrgMemoryConfigSchema
>;
export type CreateOrgMemoryConfigParsed = z.output<
  typeof CreateOrgMemoryConfigSchema
>;

export const UpdateOrgMemoryConfigSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  orgNamespace: z.string().trim().min(1).max(120).optional(),
  currentQuarter: QuarterSchema.optional(),
  maxAgeQuarters: z.number().int().min(1).max(8).optional(),
  baselineBuildPassRate: z.number().min(0).max(100).optional(),
  enableR24HybridRag: z.boolean().optional(),
  enableR16TelemetryFeedback: z.boolean().optional(),
  enableR42MultiHop: z.boolean().optional(),
  status: OrgMemoryStatusSchema.optional(),
  expectedVersion: z.number().int().min(1).optional(),
});

export type UpdateOrgMemoryConfigInput = z.input<
  typeof UpdateOrgMemoryConfigSchema
>;
export type UpdateOrgMemoryConfigParsed = z.output<
  typeof UpdateOrgMemoryConfigSchema
>;

export const RememberPatternSchema = z.object({
  patternKey: z.string().trim().min(1, "patternKey is required").max(120),
  title: z.string().trim().min(1, "title is required").max(160),
  componentSnippet: z
    .string()
    .min(1, "componentSnippet is required")
    .max(50_000),
  tags: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
  recordedQuarter: QuarterSchema,
  observedBuildPassRate: z.number().min(0).max(100),
});

export type RememberPatternInput = z.input<typeof RememberPatternSchema>;
export type RememberPatternParsed = z.output<typeof RememberPatternSchema>;

export interface OrgMemoryConfigPayload {
  name: string;
  orgNamespace: string;
  currentQuarter: string;
  maxAgeQuarters: number;
  baselineBuildPassRate: number;
  enableR24HybridRag: boolean;
  enableR16TelemetryFeedback: boolean;
  enableR42MultiHop: boolean;
  patternCount: number;
  activePatternCount: number;
  deprecatedPatternCount: number;
  lastRecordedQuarter: string | null;
  lastBuildPassDeltaPct: number | null;
  deletedAt: string | null;
}

export interface SecretPatternRule {
  label: string;
  regex: RegExp;
}

export const SECRET_SNIPPET_RULES: readonly SecretPatternRule[] = [
  {
    label: "OpenAI/API secret key prefix (sk-)",
    regex: /\bsk-[A-Za-z0-9_-]{8,}\b/,
  },
  { label: "AWS access key ID prefix (AKIA)", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "AWS temporary key prefix (ASIA)", regex: /\bASIA[0-9A-Z]{16}\b/ },
  {
    label: "GitHub token prefix (ghp_/gho_/github_pat_)",
    regex:
      /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  },
  {
    label: "Private key PEM block",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/,
  },
  {
    label: "Stripe live key prefix (rk_live_/pk_live_)",
    regex: /\b(?:rk|pk)_live_[A-Za-z0-9]{16,}\b/,
  },
  {
    label: "Google API key prefix (AIza)",
    regex: /\bAIza[0-9A-Za-z_-]{20,}\b/,
  },
  {
    label: "Hardcoded bearer token literal",
    regex: /\bBearer\s+[A-Za-z0-9._-]{24,}\b/i,
  },
];

export function detectSecretLiteral(snippet: string): string | null {
  for (const rule of SECRET_SNIPPET_RULES) {
    if (rule.regex.test(snippet)) {
      return rule.label;
    }
  }
  return null;
}

export function quarterToOrdinal(quarter: string): number {
  const match = /^(\d{4})-Q([1-4])$/.exec(quarter.trim());
  if (!match) {
    throw new OrgPatternMemoryValidationError(
      `Invalid quarter format: "${quarter}"`,
    );
  }
  const year = Number(match[1]);
  const q = Number(match[2]);
  return year * 4 + (q - 1);
}

export function computeQuarterDistance(
  recordedQuarter: string,
  currentQuarter: string,
): number {
  return quarterToOrdinal(currentQuarter) - quarterToOrdinal(recordedQuarter);
}

export function buildSynergySources(config: {
  enableR24HybridRag: boolean;
  enableR16TelemetryFeedback: boolean;
  enableR42MultiHop: boolean;
}): string[] {
  const sources: string[] = [];
  if (config.enableR24HybridRag) {
    sources.push("R24-HYBRID-RAG");
  }
  if (config.enableR16TelemetryFeedback) {
    sources.push("R16-TELEMETRY-FEEDBACK");
  }
  if (config.enableR42MultiHop) {
    sources.push("R42-MULTI-HOP");
  }
  return sources;
}

export class OrgPatternMemoryNotFoundError extends Error {
  readonly code = "ORG_PATTERN_MEMORY_NOT_FOUND" as const;
  readonly statusCode = 404 as const;

  constructor(message = "Org pattern memory configuration not found") {
    super(message);
    this.name = "OrgPatternMemoryNotFoundError";
  }
}

export class OrgPatternMemoryValidationError extends Error {
  readonly code = "ORG_PATTERN_MEMORY_VALIDATION_ERROR" as const;
  readonly statusCode = 400 as const;

  constructor(message = "Invalid org pattern memory input") {
    super(message);
    this.name = "OrgPatternMemoryValidationError";
  }
}
