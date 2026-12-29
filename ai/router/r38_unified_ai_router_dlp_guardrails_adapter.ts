import { sha256Checksum } from "../../src/server/prod/runtime_primitives";
import {
  type OpenAiChatCompletionUsage,
  type OpenAiChatMessage,
  type R38AiRouterDlpCreateInput,
  type R38AiRouterDlpCreateParsed,
  R38AiRouterDlpCreateSchema,
  type R38AiRouterDlpMode,
  type R38AiRouterDlpStatus,
  type R38AiRouterDlpTaskType,
  type R38DlpAction,
} from "./r38_unified_ai_router_dlp_guardrails_schema";

export type DlpFindingType =
  | "AWS_ACCESS_KEY"
  | "API_KEY"
  | "GITHUB_PAT"
  | "JWT_TOKEN"
  | "PEM_PRIVATE_KEY"
  | "CREDIT_CARD"
  | "SSN"
  | "EMAIL";

export interface DlpFindingSummary {
  type: DlpFindingType;
  count: number;
  redactionToken: string;
}

export interface DlpScanResult {
  dlpMode: R38AiRouterDlpMode;
  dlpAction: R38DlpAction;
  blocked: boolean;
  findingsCount: number;
  findings: DlpFindingSummary[];
  sanitizedPrompt: string;
  promptChecksum: string;
  sanitizedPromptChecksum: string;
}

export type RouterCatalogModelId =
  | "gemini-2.5-flash"
  | "claude-sonnet-4"
  | "gpt-5-codex"
  | "qwen3-coder-32b";

export interface RouterModelSpec {
  id: string;
  provider: string;
  costPer1kUsd: number;
  p95LatencyMs: number;
  qualityScore: number;
  estimatedCostUsd?: number;
  estimatedLatencyMs?: number;
  qualityByTask?: Record<R38AiRouterDlpTaskType, number>;
}

export interface CatalogRouterModelSpec extends RouterModelSpec {
  id: RouterCatalogModelId;
  estimatedCostUsd: number;
  estimatedLatencyMs: number;
  qualityByTask: Record<R38AiRouterDlpTaskType, number>;
}

export interface ModelSelectionResult {
  selectedModel: string;
  provider: string;
  estimatedCostUsd: number;
  estimatedLatencyMs: number;
  costPer1kUsd: number;
  p95LatencyMs: number;
  qualityScore: number;
  paretoFrontier: string[];
  fallbackChain: string[];
  constraintFallback: boolean;
}

export interface R38AiRouterDlpExecutionResult {
  status: Extract<R38AiRouterDlpStatus, "routed" | "dlp_blocked">;
  taskType: R38AiRouterDlpTaskType;
  requestedModel: string;
  dlpMode: R38AiRouterDlpMode;
  dlpAction: R38DlpAction;
  blocked: boolean;
  findingsCount: number;
  findings: DlpFindingSummary[];
  sanitizedPrompt: string;
  sanitizedMessages: OpenAiChatMessage[] | null;
  promptChecksum: string;
  sanitizedPromptChecksum: string;
  routing: ModelSelectionResult | null;
  responsePreview: string | null;
  usage: OpenAiChatCompletionUsage;
  overheadMs: number;
  executionChecksum: string;
}

export interface R38AiRouterDlpAdapter {
  route(input: R38AiRouterDlpCreateInput): R38AiRouterDlpExecutionResult;
}

interface DlpRule {
  type: DlpFindingType;
  pattern: RegExp;
  validator?: (match: string) => boolean;
}

/**
 * Validates a 13–19 digit payment card number using the Luhn checksum algorithm.
 */
export function isValidLuhn(raw: string): boolean {
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 13 || digits.length > 19) {
    return false;
  }
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) {
      return false;
    }
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

const DLP_RULES: readonly DlpRule[] = [
  {
    type: "PEM_PRIVATE_KEY",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    type: "JWT_TOKEN",
    pattern: /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  },
  {
    type: "AWS_ACCESS_KEY",
    pattern: /AKIA[0-9A-Z]{16}/g,
  },
  {
    type: "GITHUB_PAT",
    pattern: /gh[pousr]_[A-Za-z0-9]{20,}/g,
  },
  {
    type: "API_KEY",
    pattern: /sk-[A-Za-z0-9_-]{16,}/g,
  },
  {
    type: "CREDIT_CARD",
    pattern: /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g,
    validator: (match) => isValidLuhn(match),
  },
  {
    type: "SSN",
    pattern: /\b\d{3}-\d{2}-\d{4}\b/g,
  },
  {
    type: "EMAIL",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
];

export const AI_ROUTER_MODEL_CATALOG: readonly CatalogRouterModelSpec[] = [
  {
    id: "qwen3-coder-32b",
    provider: "alibaba",
    costPer1kUsd: 0.008,
    p95LatencyMs: 420,
    qualityScore: 0.84,
    estimatedCostUsd: 0.008,
    estimatedLatencyMs: 420,
    qualityByTask: {
      codegen: 0.84,
      refactor: 0.83,
      review: 0.8,
      chat: 0.78,
    },
  },
  {
    id: "gemini-2.5-flash",
    provider: "google",
    costPer1kUsd: 0.012,
    p95LatencyMs: 550,
    qualityScore: 0.88,
    estimatedCostUsd: 0.012,
    estimatedLatencyMs: 550,
    qualityByTask: {
      codegen: 0.88,
      refactor: 0.87,
      review: 0.86,
      chat: 0.9,
    },
  },
  {
    id: "claude-sonnet-4",
    provider: "anthropic",
    costPer1kUsd: 0.065,
    p95LatencyMs: 1450,
    qualityScore: 0.95,
    estimatedCostUsd: 0.065,
    estimatedLatencyMs: 1450,
    qualityByTask: {
      codegen: 0.95,
      refactor: 0.96,
      review: 0.95,
      chat: 0.94,
    },
  },
  {
    id: "gpt-5-codex",
    provider: "openai",
    costPer1kUsd: 0.095,
    p95LatencyMs: 2100,
    qualityScore: 0.97,
    estimatedCostUsd: 0.095,
    estimatedLatencyMs: 2100,
    qualityByTask: {
      codegen: 0.97,
      refactor: 0.95,
      review: 0.94,
      chat: 0.91,
    },
  },
];

export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export function extractEffectivePrompt(
  input: Pick<R38AiRouterDlpCreateParsed, "prompt" | "messages">,
): string {
  const sections: string[] = [];
  if (typeof input.prompt === "string" && input.prompt.trim().length > 0) {
    sections.push(input.prompt);
  }
  if (Array.isArray(input.messages) && input.messages.length > 0) {
    const formattedMessages = input.messages
      .map((msg) => `${msg.role}: ${msg.content}`)
      .join("\n");
    sections.push(formattedMessages);
  }
  return sections.join("\n");
}

export function scanAndSanitizePrompt(
  prompt: string,
  dlpMode: R38AiRouterDlpMode,
): DlpScanResult {
  const findings: DlpFindingSummary[] = [];
  let redacted = prompt;
  let totalFindings = 0;

  for (const rule of DLP_RULES) {
    const token = `[REDACTED:${rule.type}]`;
    let count = 0;
    redacted = redacted.replace(rule.pattern, (match) => {
      if (rule.validator && !rule.validator(match)) {
        return match;
      }
      count += 1;
      return token;
    });
    if (count > 0) {
      totalFindings += count;
      findings.push({
        type: rule.type,
        count,
        redactionToken: token,
      });
    }
  }

  const blocked = dlpMode === "block" && totalFindings > 0;
  const dlpAction: R38DlpAction = blocked
    ? "blocked"
    : totalFindings > 0
      ? "redacted"
      : "pass";
  const sanitizedPrompt = blocked ? "[BLOCKED_BY_DLP_POLICY]" : redacted;

  return {
    dlpMode,
    dlpAction,
    blocked,
    findingsCount: totalFindings,
    findings,
    sanitizedPrompt,
    promptChecksum: sha256Checksum(prompt),
    sanitizedPromptChecksum: sha256Checksum(sanitizedPrompt),
  };
}

export function sanitizeChatMessages(
  messages: readonly OpenAiChatMessage[],
  dlpMode: R38AiRouterDlpMode,
): OpenAiChatMessage[] {
  return messages.map((msg) => {
    const scan = scanAndSanitizePrompt(msg.content, dlpMode);
    return {
      role: msg.role,
      content: scan.sanitizedPrompt,
    };
  });
}

function strictlyDominates(a: RouterModelSpec, b: RouterModelSpec): boolean {
  const noWorse =
    a.costPer1kUsd <= b.costPer1kUsd &&
    a.p95LatencyMs <= b.p95LatencyMs &&
    a.qualityScore >= b.qualityScore;
  if (!noWorse) return false;
  return (
    a.costPer1kUsd < b.costPer1kUsd ||
    a.p95LatencyMs < b.p95LatencyMs ||
    a.qualityScore > b.qualityScore
  );
}

/**
 * Computes the true mathematical Pareto frontier by eliminating every model
 * strictly dominated on (costPer1kUsd, p95LatencyMs, qualityScore).
 */
export function computeParetoFrontier(
  models: readonly RouterModelSpec[],
): RouterModelSpec[] {
  return models.filter(
    (candidate, candidateIdx) =>
      !models.some(
        (other, otherIdx) =>
          otherIdx !== candidateIdx && strictlyDominates(other, candidate),
      ),
  );
}

function normalizeWeights(
  qualityWeight: number,
  costWeight: number,
  latencyWeight: number,
): { quality: number; cost: number; latency: number } {
  const sum = qualityWeight + costWeight + latencyWeight;
  if (sum <= 0) {
    return { quality: 0.65, cost: 0.2, latency: 0.15 };
  }
  return {
    quality: qualityWeight / sum,
    cost: costWeight / sum,
    latency: latencyWeight / sum,
  };
}

function scoreCandidate(
  model: RouterModelSpec,
  maxCostUsd: number,
  maxLatencyMs: number,
  weights: { quality: number; cost: number; latency: number },
  constraintFallback: boolean,
): number {
  if (constraintFallback) {
    const costOver =
      Math.max(0, model.costPer1kUsd - maxCostUsd) /
      Math.max(maxCostUsd, 0.001);
    const latencyOver =
      Math.max(0, model.p95LatencyMs - maxLatencyMs) /
      Math.max(maxLatencyMs, 1);
    return -(costOver + latencyOver) + model.qualityScore * 0.05;
  }

  const costHeadroom = Math.max(
    0,
    1 - model.costPer1kUsd / Math.max(maxCostUsd, 0.0001),
  );
  const latencyHeadroom = Math.max(
    0,
    1 - model.p95LatencyMs / Math.max(maxLatencyMs, 1),
  );

  return (
    model.qualityScore * weights.quality +
    costHeadroom * weights.cost +
    latencyHeadroom * weights.latency
  );
}

export function selectParetoOptimalModel(params: {
  taskType: R38AiRouterDlpTaskType;
  maxCostUsd: number;
  maxLatencyMs: number;
  model?: string;
  qualityWeight?: number;
  costWeight?: number;
  latencyWeight?: number;
  catalog?: readonly RouterModelSpec[];
}): ModelSelectionResult {
  const rawCatalog = params.catalog ?? AI_ROUTER_MODEL_CATALOG;
  const projectedCatalog: RouterModelSpec[] = rawCatalog.map((m) => ({
    ...m,
    costPer1kUsd: m.costPer1kUsd,
    p95LatencyMs: m.p95LatencyMs,
    qualityScore: m.qualityByTask?.[params.taskType] ?? m.qualityScore,
    estimatedCostUsd: m.estimatedCostUsd ?? m.costPer1kUsd,
    estimatedLatencyMs: m.estimatedLatencyMs ?? m.p95LatencyMs,
  }));

  const eligible = projectedCatalog.filter(
    (model) =>
      model.costPer1kUsd <= params.maxCostUsd &&
      model.p95LatencyMs <= params.maxLatencyMs,
  );

  const constraintFallback = eligible.length === 0;
  const pool = constraintFallback ? projectedCatalog : eligible;

  const frontier = computeParetoFrontier(pool);
  const weights = normalizeWeights(
    params.qualityWeight ?? 0.65,
    params.costWeight ?? 0.2,
    params.latencyWeight ?? 0.15,
  );

  const sortRanked = (list: readonly RouterModelSpec[]): RouterModelSpec[] =>
    [...list].sort((a, b) => {
      const aScore = scoreCandidate(
        a,
        params.maxCostUsd,
        params.maxLatencyMs,
        weights,
        constraintFallback,
      );
      const bScore = scoreCandidate(
        b,
        params.maxCostUsd,
        params.maxLatencyMs,
        weights,
        constraintFallback,
      );
      if (bScore !== aScore) return bScore - aScore;
      return a.id.localeCompare(b.id);
    });

  const rankedFrontier = sortRanked(frontier);
  const frontierIds = new Set(rankedFrontier.map((m) => m.id));
  const rankedRemainder = sortRanked(
    projectedCatalog.filter((m) => !frontierIds.has(m.id)),
  );

  const requestedExplicit =
    params.model && params.model !== "auto"
      ? projectedCatalog.find((m) => m.id === params.model)
      : undefined;

  const winner = requestedExplicit ?? rankedFrontier[0] ?? projectedCatalog[0]!;

  const orderedPool = [...rankedFrontier, ...rankedRemainder];
  const fallbackChain = orderedPool
    .map((m) => m.id)
    .filter((id) => id !== winner.id);

  return {
    selectedModel: winner.id,
    provider: winner.provider,
    estimatedCostUsd: winner.estimatedCostUsd ?? winner.costPer1kUsd,
    estimatedLatencyMs: winner.estimatedLatencyMs ?? winner.p95LatencyMs,
    costPer1kUsd: winner.costPer1kUsd,
    p95LatencyMs: winner.p95LatencyMs,
    qualityScore: winner.qualityScore,
    paretoFrontier: rankedFrontier.map((m) => m.id),
    fallbackChain,
    constraintFallback,
  };
}

export class DefaultR38AiRouterDlpAdapter implements R38AiRouterDlpAdapter {
  route(input: R38AiRouterDlpCreateInput): R38AiRouterDlpExecutionResult {
    const startedAt = performance.now();
    const parsed = R38AiRouterDlpCreateSchema.parse(input);

    if (parsed.simulateDegraded === true) {
      throw new Error("OWN04_AI_ROUTER_UNAVAILABLE");
    }

    const effectivePrompt = extractEffectivePrompt(parsed);
    const scan = scanAndSanitizePrompt(effectivePrompt, parsed.dlpMode);
    const sanitizedMessages = parsed.messages
      ? sanitizeChatMessages(parsed.messages, parsed.dlpMode)
      : null;

    const promptTokens = estimateTokens(scan.sanitizedPrompt);

    if (scan.blocked) {
      const overheadMs = Number(
        Math.max(0, performance.now() - startedAt).toFixed(3),
      );
      const executionChecksum = sha256Checksum({
        status: "dlp_blocked",
        taskType: parsed.taskType,
        requestedModel: parsed.model,
        dlpMode: scan.dlpMode,
        findings: scan.findings,
        sanitizedPromptChecksum: scan.sanitizedPromptChecksum,
      });

      return {
        status: "dlp_blocked",
        taskType: parsed.taskType,
        requestedModel: parsed.model,
        dlpMode: scan.dlpMode,
        dlpAction: "blocked",
        blocked: true,
        findingsCount: scan.findingsCount,
        findings: scan.findings,
        sanitizedPrompt: scan.sanitizedPrompt,
        sanitizedMessages,
        promptChecksum: scan.promptChecksum,
        sanitizedPromptChecksum: scan.sanitizedPromptChecksum,
        routing: null,
        responsePreview: null,
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: 0,
          total_tokens: promptTokens,
        },
        overheadMs,
        executionChecksum,
      };
    }

    const routing = selectParetoOptimalModel({
      taskType: parsed.taskType,
      maxCostUsd: parsed.maxCostUsd,
      maxLatencyMs: parsed.maxLatencyMs,
      model: parsed.model,
      qualityWeight: parsed.qualityWeight,
      costWeight: parsed.costWeight,
      latencyWeight: parsed.latencyWeight,
    });

    const responsePreview = `[${routing.selectedModel}:${parsed.taskType}] Processed sanitized prompt (${scan.sanitizedPrompt.length} chars, ${scan.findingsCount} DLP findings redacted).`;
    const completionTokens = estimateTokens(responsePreview);
    const overheadMs = Number(
      Math.max(0, performance.now() - startedAt).toFixed(3),
    );

    const executionChecksum = sha256Checksum({
      status: "routed",
      taskType: parsed.taskType,
      requestedModel: parsed.model,
      dlpMode: scan.dlpMode,
      findings: scan.findings,
      sanitizedPromptChecksum: scan.sanitizedPromptChecksum,
      selectedModel: routing.selectedModel,
    });

    return {
      status: "routed",
      taskType: parsed.taskType,
      requestedModel: parsed.model,
      dlpMode: scan.dlpMode,
      dlpAction: scan.dlpAction,
      blocked: false,
      findingsCount: scan.findingsCount,
      findings: scan.findings,
      sanitizedPrompt: scan.sanitizedPrompt,
      sanitizedMessages,
      promptChecksum: scan.promptChecksum,
      sanitizedPromptChecksum: scan.sanitizedPromptChecksum,
      routing,
      responsePreview,
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
      overheadMs,
      executionChecksum,
    };
  }
}
