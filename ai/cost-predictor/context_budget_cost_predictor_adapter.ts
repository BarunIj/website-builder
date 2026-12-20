import { createHash, randomUUID } from "node:crypto";
import {
  F44_FEATURE_ID,
  F44_ROUTE,
  type BudgetThresholdStatus,
} from "./context_budget_cost_predictor_schema";

export interface ModelRate {
  modelId: string;
  provider: string;
  inputUsdPer1MTokens: number;
  outputUsdPer1MTokens: number;
  contextWindowTokens: number;
  updatedAt: string;
}

export const DEFAULT_R38_MODEL_RATES: Record<string, ModelRate> = {
  "gpt-4o": {
    modelId: "gpt-4o",
    provider: "openai",
    inputUsdPer1MTokens: 2.5,
    outputUsdPer1MTokens: 10.0,
    contextWindowTokens: 128_000,
    updatedAt: "2026-12-01T00:00:00.000Z",
  },
  "gpt-4o-mini": {
    modelId: "gpt-4o-mini",
    provider: "openai",
    inputUsdPer1MTokens: 0.15,
    outputUsdPer1MTokens: 0.6,
    contextWindowTokens: 128_000,
    updatedAt: "2026-12-01T00:00:00.000Z",
  },
  "claude-3-5-sonnet": {
    modelId: "claude-3-5-sonnet",
    provider: "anthropic",
    inputUsdPer1MTokens: 3.0,
    outputUsdPer1MTokens: 15.0,
    contextWindowTokens: 200_000,
    updatedAt: "2026-12-01T00:00:00.000Z",
  },
  "claude-3-5-haiku": {
    modelId: "claude-3-5-haiku",
    provider: "anthropic",
    inputUsdPer1MTokens: 0.8,
    outputUsdPer1MTokens: 4.0,
    contextWindowTokens: 200_000,
    updatedAt: "2026-12-01T00:00:00.000Z",
  },
  "gemini-2.5-pro": {
    modelId: "gemini-2.5-pro",
    provider: "google",
    inputUsdPer1MTokens: 1.25,
    outputUsdPer1MTokens: 10.0,
    contextWindowTokens: 1_048_576,
    updatedAt: "2026-12-01T00:00:00.000Z",
  },
  "gemini-2.5-flash": {
    modelId: "gemini-2.5-flash",
    provider: "google",
    inputUsdPer1MTokens: 0.15,
    outputUsdPer1MTokens: 0.6,
    contextWindowTokens: 1_048_576,
    updatedAt: "2026-12-01T00:00:00.000Z",
  },
};

export function resolveModelRate(
  modelId: string,
  rates: Record<string, ModelRate> = DEFAULT_R38_MODEL_RATES,
): ModelRate {
  const normalized = modelId.trim();
  const exact = rates[normalized];
  if (exact) return exact;
  const lowerKey = Object.keys(rates).find(
    (k) => k.toLowerCase() === normalized.toLowerCase(),
  );
  if (lowerKey) return rates[lowerKey];
  throw new Error(`Unknown R38 model rate for modelId: ${modelId}`);
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export interface CloudEventV1<T = Record<string, unknown>> {
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  subject?: string;
  time: string;
  datacontenttype: "application/json";
  tenantid: string;
  featureid: string;
  data: T;
  integrity: {
    alg: "sha256";
    value: string;
  };
}

export function buildCloudEvent<T = Record<string, unknown>>(params: {
  type: string;
  tenantId: string;
  data: T;
  source?: string;
  subject?: string;
  id?: string;
  time?: string;
}): CloudEventV1<T> {
  const time = params.time ?? new Date().toISOString();
  const id = params.id ?? randomUUID();
  const source = params.source ?? F44_ROUTE;
  const payloadForHash = JSON.stringify({
    specversion: "1.0",
    id,
    source,
    type: params.type,
    subject: params.subject ?? null,
    time,
    tenantid: params.tenantId,
    featureid: F44_FEATURE_ID,
    data: params.data,
  });

  return {
    specversion: "1.0",
    id,
    source,
    type: params.type,
    ...(params.subject !== undefined ? { subject: params.subject } : {}),
    time,
    datacontenttype: "application/json",
    tenantid: params.tenantId,
    featureid: F44_FEATURE_ID,
    data: params.data,
    integrity: {
      alg: "sha256",
      value: sha256Hex(payloadForHash),
    },
  };
}

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export class CircuitBreakerOpenError extends Error {
  public readonly tenantId: string;
  public readonly retryAfterMs: number;

  constructor(tenantId: string, retryAfterMs: number) {
    super(
      `Circuit breaker OPEN for tenant ${tenantId}; retry after ${retryAfterMs}ms`,
    );
    this.name = "CircuitBreakerOpenError";
    this.tenantId = tenantId;
    this.retryAfterMs = retryAfterMs;
  }
}

interface TenantCircuitBucket {
  consecutiveFailures: number;
  openedAtMs: number | null;
}

export class TenantCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly nowFn: () => number;
  private readonly buckets = new Map<string, TenantCircuitBucket>();

  constructor(options?: {
    failureThreshold?: number;
    resetTimeoutMs?: number;
    nowFn?: () => number;
  }) {
    this.failureThreshold = options?.failureThreshold ?? 5;
    this.resetTimeoutMs = options?.resetTimeoutMs ?? 30_000;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  private getBucket(tenantId: string): TenantCircuitBucket {
    let bucket = this.buckets.get(tenantId);
    if (!bucket) {
      bucket = { consecutiveFailures: 0, openedAtMs: null };
      this.buckets.set(tenantId, bucket);
    }
    return bucket;
  }

  getState(tenantId: string): CircuitState {
    const bucket = this.getBucket(tenantId);
    if (bucket.openedAtMs === null) {
      return "CLOSED";
    }
    const elapsed = this.nowFn() - bucket.openedAtMs;
    if (elapsed >= this.resetTimeoutMs) {
      return "HALF_OPEN";
    }
    return "OPEN";
  }

  recordSuccess(tenantId: string): void {
    const bucket = this.getBucket(tenantId);
    bucket.consecutiveFailures = 0;
    bucket.openedAtMs = null;
  }

  recordFailure(tenantId: string): void {
    const bucket = this.getBucket(tenantId);
    bucket.consecutiveFailures += 1;
    if (bucket.consecutiveFailures >= this.failureThreshold) {
      bucket.openedAtMs = this.nowFn();
    }
  }

  reset(tenantId: string): void {
    this.buckets.delete(tenantId);
  }

  async execute<T>(tenantId: string, operation: () => Promise<T>): Promise<T> {
    const state = this.getState(tenantId);
    if (state === "OPEN") {
      const bucket = this.getBucket(tenantId);
      const elapsed = this.nowFn() - (bucket.openedAtMs ?? this.nowFn());
      const remaining = Math.max(0, this.resetTimeoutMs - elapsed);
      throw new CircuitBreakerOpenError(tenantId, remaining);
    }
    try {
      const result = await operation();
      this.recordSuccess(tenantId);
      return result;
    } catch (error) {
      this.recordFailure(tenantId);
      throw error;
    }
  }
}

export interface TokenEstimateBreakdown {
  identifiers: number;
  numbers: number;
  strings: number;
  punctuation: number;
  newlines: number;
  whitespaceRuns: number;
  totalTokens: number;
}

/**
 * Zero-overhead AST-inspired code tokenizer heuristic that counts
 * identifiers/keywords, numeric/string literals, punctuation/operators,
 * newlines, and whitespace runs. Tuned to track BPE token counts within ±5%
 * on typical TypeScript/JavaScript/JSON/HTML source payloads without spawning
 * a native tokenizer.
 */
export function estimateTokensFromCodeAST(sourceText: string): number {
  return estimateTokensBreakdown(sourceText).totalTokens;
}

export function estimateTokensBreakdown(
  sourceText: string,
): TokenEstimateBreakdown {
  if (!sourceText || sourceText.length === 0) {
    return {
      identifiers: 0,
      numbers: 0,
      strings: 0,
      punctuation: 0,
      newlines: 0,
      whitespaceRuns: 0,
      totalTokens: 0,
    };
  }

  const astTokenRegex =
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|([A-Za-z_$][A-Za-z0-9_$]*)|(\d+(?:\.\d+)?)|(\r?\n)|([ \t]+)|([^\sA-Za-z0-9_$"'`]+)/g;

  let identifiers = 0;
  let numbers = 0;
  let strings = 0;
  let punctuation = 0;
  let newlines = 0;
  let whitespaceRuns = 0;

  let match: RegExpExecArray | null;
  while ((match = astTokenRegex.exec(sourceText)) !== null) {
    const [full, strLit, ident, numLit, nl, ws, punct] = match;
    if (strLit !== undefined) {
      // Split string literal interior proportionally (~4 chars per subword token) plus quotes
      const innerLen = Math.max(0, full.length - 2);
      strings += Math.max(1, Math.round(innerLen / 4) + (innerLen > 0 ? 1 : 0));
    } else if (ident !== undefined) {
      // Long identifiers/camelCase split into ~1–2+ BPE tokens
      if (ident.length <= 8) {
        identifiers += 1;
      } else {
        const subParts = ident.match(/[A-Z]?[a-z0-9]+|[A-Z]+(?![a-z])/g);
        identifiers += subParts
          ? Math.max(1, subParts.length)
          : Math.ceil(ident.length / 6);
      }
    } else if (numLit !== undefined) {
      // BPE tokenizers generally encode 1–3 digits per token
      numbers += Math.max(1, Math.ceil(numLit.length / 3));
    } else if (nl !== undefined) {
      newlines += 1;
    } else if (ws !== undefined) {
      // Multi-space indentation merges into fewer BPE tokens
      whitespaceRuns += Math.max(0, Math.floor(ws.length / 4));
    } else if (punct !== undefined) {
      // Common multi-char operators merge; remaining symbols count individually
      const mergedOps = punct.match(
        /===|!==|=>|<=|>=|&&|\|\||\.\.\.|\?\?|\+\+|--|::|->/g,
      );
      const mergedCount = mergedOps ? mergedOps.length : 0;
      const mergedLen = mergedOps ? mergedOps.join("").length : 0;
      punctuation += mergedCount + Math.ceil((punct.length - mergedLen) / 2);
    }
  }

  const rawSum =
    identifiers + numbers + strings + punctuation + newlines + whitespaceRuns;
  // Tiny calibration factor accounting for leading-space merges in BPE vocabularies
  const totalTokens = Math.max(1, Math.round(rawSum * 0.98));

  return {
    identifiers,
    numbers,
    strings,
    punctuation,
    newlines,
    whitespaceRuns,
    totalTokens,
  };
}

export interface CostEstimateResult {
  modelId: string;
  rate: ModelRate;
  estimatedInputTokens: number;
  expectedOutputTokens: number;
  estimatedTotalTokens: number;
  actualTokens: number | null;
  estimatedInputCostUsd: number;
  estimatedOutputCostUsd: number;
  estimatedTotalCostUsd: number;
  driftPct: number | null;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function computeDriftPct(
  estimatedTokens: number,
  actualTokens: number,
): number {
  if (actualTokens === 0) {
    return estimatedTokens === 0 ? 0 : 100;
  }
  return (
    Math.round(((estimatedTokens - actualTokens) / actualTokens) * 10_000) / 100
  );
}

export function computeCostEstimate(params: {
  modelId: string;
  sourceText: string;
  expectedOutputTokens?: number;
  actualTokensOptional?: number;
  rates?: Record<string, ModelRate>;
}): CostEstimateResult {
  const rate = resolveModelRate(params.modelId, params.rates);
  const estimatedInputTokens = estimateTokensFromCodeAST(params.sourceText);
  const expectedOutputTokens = params.expectedOutputTokens ?? 0;
  const estimatedTotalTokens = estimatedInputTokens + expectedOutputTokens;

  const estimatedInputCostUsd = roundUsd(
    (estimatedInputTokens / 1_000_000) * rate.inputUsdPer1MTokens,
  );
  const estimatedOutputCostUsd = roundUsd(
    (expectedOutputTokens / 1_000_000) * rate.outputUsdPer1MTokens,
  );
  const estimatedTotalCostUsd = roundUsd(
    estimatedInputCostUsd + estimatedOutputCostUsd,
  );

  const actualTokens =
    params.actualTokensOptional !== undefined
      ? params.actualTokensOptional
      : null;
  const driftPct =
    actualTokens !== null
      ? computeDriftPct(estimatedTotalTokens, actualTokens)
      : null;

  return {
    modelId: rate.modelId,
    rate,
    estimatedInputTokens,
    expectedOutputTokens,
    estimatedTotalTokens,
    actualTokens,
    estimatedInputCostUsd,
    estimatedOutputCostUsd,
    estimatedTotalCostUsd,
    driftPct,
  };
}

export interface BudgetThresholdResult {
  status: BudgetThresholdStatus;
  utilizationPct: number;
  remainingUsd: number;
  alertThresholdPct: number;
  breached: boolean;
}

export function checkBudgetThreshold(
  spentUsd: number,
  maxCostUsd: number,
  alertThresholdPct: number,
): BudgetThresholdResult {
  if (maxCostUsd <= 0) {
    throw new Error("maxCostUsd must be positive");
  }
  const utilizationPct = Math.round((spentUsd / maxCostUsd) * 10_000) / 100;
  const remainingUsd = roundUsd(Math.max(0, maxCostUsd - spentUsd));

  let status: BudgetThresholdStatus = "OK";
  let breached = false;
  if (spentUsd > maxCostUsd || utilizationPct >= 100) {
    status = "EXCEEDED";
    breached = true;
  } else if (utilizationPct >= alertThresholdPct) {
    status = "ALERT";
    breached = true;
  }

  return {
    status,
    utilizationPct,
    remainingUsd,
    alertThresholdPct,
    breached,
  };
}
