import { createHash, randomUUID } from "node:crypto";
import type { MatchTier } from "./ast_surgical_patcher_schema";

export interface CloudEventV1<T = unknown> {
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  time: string;
  datacontenttype: "application/json";
  subject?: string;
  tenantid?: string;
  data: T;
}

export interface BuildCloudEventInput<T = unknown> {
  type: string;
  source: string;
  data: T;
  subject?: string;
  tenantId?: string;
  id?: string;
  time?: string;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function buildCloudEvent<T = unknown>(
  input: BuildCloudEventInput<T>,
): CloudEventV1<T> {
  const event: CloudEventV1<T> = {
    specversion: "1.0",
    id: input.id ?? randomUUID(),
    source: input.source,
    type: input.type,
    time: input.time ?? new Date().toISOString(),
    datacontenttype: "application/json",
    data: input.data,
  };
  if (input.subject !== undefined) {
    event.subject = input.subject;
  }
  if (input.tenantId !== undefined) {
    event.tenantid = input.tenantId;
  }
  return event;
}

export type CircuitState = "closed" | "open" | "half-open";

interface TenantBreakerRecord {
  failures: number;
  openedAtMs: number | null;
  state: CircuitState;
}

export class CircuitBreakerOpenError extends Error {
  public readonly tenantId: string;
  public readonly retryAfterMs: number;

  constructor(tenantId: string, retryAfterMs: number) {
    super(
      `Circuit breaker is open for tenant "${tenantId}". Retry after ${Math.max(0, Math.ceil(retryAfterMs / 1000))}s.`,
    );
    this.name = "CircuitBreakerOpenError";
    this.tenantId = tenantId;
    this.retryAfterMs = Math.max(0, retryAfterMs);
  }
}

export class TenantCircuitBreaker {
  public readonly failureThreshold: number;
  public readonly cooldownMs: number;
  private readonly records = new Map<string, TenantBreakerRecord>();

  constructor(failureThreshold = 5, cooldownMs = 30_000) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
  }

  private getOrCreate(tenantId: string): TenantBreakerRecord {
    let record = this.records.get(tenantId);
    if (!record) {
      record = { failures: 0, openedAtMs: null, state: "closed" };
      this.records.set(tenantId, record);
    }
    return record;
  }

  public getState(tenantId: string, nowMs = Date.now()): CircuitState {
    const record = this.records.get(tenantId);
    if (!record) {
      return "closed";
    }
    if (record.state === "open" && record.openedAtMs !== null) {
      if (nowMs - record.openedAtMs >= this.cooldownMs) {
        record.state = "half-open";
      }
    }
    return record.state;
  }

  public getFailureCount(tenantId: string): number {
    return this.records.get(tenantId)?.failures ?? 0;
  }

  public canExecute(tenantId: string, nowMs = Date.now()): boolean {
    return this.getState(tenantId, nowMs) !== "open";
  }

  public assertCanExecute(tenantId: string, nowMs = Date.now()): void {
    const state = this.getState(tenantId, nowMs);
    if (state === "open") {
      const record = this.getOrCreate(tenantId);
      const elapsed =
        record.openedAtMs === null ? 0 : nowMs - record.openedAtMs;
      throw new CircuitBreakerOpenError(tenantId, this.cooldownMs - elapsed);
    }
  }

  public recordSuccess(tenantId: string): void {
    this.records.set(tenantId, {
      failures: 0,
      openedAtMs: null,
      state: "closed",
    });
  }

  public recordFailure(tenantId: string, nowMs = Date.now()): CircuitState {
    const record = this.getOrCreate(tenantId);
    record.failures += 1;
    if (
      record.state === "half-open" ||
      record.failures >= this.failureThreshold
    ) {
      record.state = "open";
      record.openedAtMs = nowMs;
    }
    return record.state;
  }

  public reset(tenantId?: string): void {
    if (tenantId !== undefined) {
      this.records.delete(tenantId);
    } else {
      this.records.clear();
    }
  }

  public async execute<T>(
    tenantId: string,
    operation: () => Promise<T> | T,
    nowMs = Date.now(),
  ): Promise<T> {
    this.assertCanExecute(tenantId, nowMs);
    try {
      const result = await operation();
      this.recordSuccess(tenantId);
      return result;
    } catch (error) {
      this.recordFailure(tenantId, nowMs);
      throw error;
    }
  }
}

export interface SurgicalPatchInput {
  originalSource: string;
  searchBlock: string;
  replaceBlock: string;
  filePath?: string;
  fuzzyMatchEnabled?: boolean;
  anchorSimilarityThreshold?: number;
}

export interface SurgicalPatchResult {
  patchedSource: string;
  matchTier: MatchTier;
  applied: boolean;
  unifiedDiff: string;
  originalTokens: number;
  patchedTokens: number;
  reductionPct: number;
  diffSha256: string;
}

/**
 * Deterministic token estimator (~4 chars per token).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

function normalizeLine(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

function tokenizeLine(line: string): Set<string> {
  const tokens = normalizeLine(line)
    .split(/[^a-zA-Z0-9_$]+/)
    .filter((t) => t.length > 0);
  return new Set(tokens);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function lineSimilarity(sourceLine: string, searchLine: string): number {
  const normSource = normalizeLine(sourceLine);
  const normSearch = normalizeLine(searchLine);
  if (normSource === normSearch) return 1;
  if (!normSource || !normSearch) return 0;

  const tokenScore = jaccardSimilarity(
    tokenizeLine(normSource),
    tokenizeLine(normSearch),
  );

  // Prefix/substring overlap signal for identifier tweaks inside similar lines.
  const shorter =
    normSource.length <= normSearch.length ? normSource : normSearch;
  const longer =
    normSource.length > normSearch.length ? normSource : normSearch;
  const containment = longer.includes(shorter)
    ? shorter.length / longer.length
    : 0;

  return Math.max(tokenScore, containment * 0.9);
}

/**
 * Produces a deterministic unified diff between originalSource and patchedSource.
 */
export function buildUnifiedDiff(
  filePath: string,
  originalSource: string,
  patchedSource: string,
  contextLines = 3,
): string {
  if (originalSource === patchedSource) {
    return "";
  }

  const origLines = originalSource.split("\n");
  const nextLines = patchedSource.split("\n");

  let prefixLen = 0;
  while (
    prefixLen < origLines.length &&
    prefixLen < nextLines.length &&
    origLines[prefixLen] === nextLines[prefixLen]
  ) {
    prefixLen += 1;
  }

  let origSuffixIdx = origLines.length - 1;
  let nextSuffixIdx = nextLines.length - 1;
  while (
    origSuffixIdx >= prefixLen &&
    nextSuffixIdx >= prefixLen &&
    origLines[origSuffixIdx] === nextLines[nextSuffixIdx]
  ) {
    origSuffixIdx -= 1;
    nextSuffixIdx -= 1;
  }

  const ctxStart = Math.max(0, prefixLen - contextLines);
  const origCtxEnd = Math.min(
    origLines.length - 1,
    origSuffixIdx + contextLines,
  );
  const nextCtxEnd = Math.min(
    nextLines.length - 1,
    nextSuffixIdx + contextLines,
  );

  const origCount = Math.max(0, origCtxEnd - ctxStart + 1);
  const nextCount = Math.max(0, nextCtxEnd - ctxStart + 1);

  const out: string[] = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${ctxStart + 1},${origCount} +${ctxStart + 1},${nextCount} @@`,
  ];

  for (let i = ctxStart; i < prefixLen; i += 1) {
    out.push(` ${origLines[i]}`);
  }
  for (let i = prefixLen; i <= origSuffixIdx; i += 1) {
    out.push(`-${origLines[i]}`);
  }
  for (let i = prefixLen; i <= nextSuffixIdx; i += 1) {
    out.push(`+${nextLines[i]}`);
  }
  for (let i = origSuffixIdx + 1; i <= origCtxEnd; i += 1) {
    out.push(` ${origLines[i]}`);
  }

  return out.join("\n");
}

function finalizePatchResult(
  filePath: string,
  originalSource: string,
  patchedSource: string,
  searchBlock: string,
  replaceBlock: string,
  matchTier: MatchTier,
  applied: boolean,
): SurgicalPatchResult {
  const originalTokens = estimateTokens(originalSource);
  const patchedTokens = estimateTokens(patchedSource);

  if (!applied) {
    return {
      patchedSource: originalSource,
      matchTier: "no-match",
      applied: false,
      unifiedDiff: "",
      originalTokens,
      patchedTokens: originalTokens,
      reductionPct: 0,
      diffSha256: sha256Hex(""),
    };
  }

  const unifiedDiff = buildUnifiedDiff(filePath, originalSource, patchedSource);
  const surgicalPayloadTokens =
    estimateTokens(searchBlock) + estimateTokens(replaceBlock);
  const rawReduction =
    originalTokens > 0
      ? ((originalTokens - surgicalPayloadTokens) / originalTokens) * 100
      : 0;
  const reductionPct = Number(
    Math.max(0, Math.min(100, rawReduction)).toFixed(2),
  );

  return {
    patchedSource,
    matchTier,
    applied: true,
    unifiedDiff,
    originalTokens,
    patchedTokens,
    reductionPct,
    diffSha256: sha256Hex(unifiedDiff),
  };
}

/**
 * 3-tier fuzzy AST-style surgical search-and-replace patcher:
 * - Tier 1: exact substring match
 * - Tier 2: whitespace-normalized line match
 * - Tier 3: anchor-window similarity match
 */
export function applySurgicalPatch(
  input: SurgicalPatchInput,
): SurgicalPatchResult {
  const {
    originalSource,
    searchBlock,
    replaceBlock,
    filePath = "file.ts",
    fuzzyMatchEnabled = true,
    anchorSimilarityThreshold = 0.6,
  } = input;

  if (!searchBlock || originalSource.length === 0) {
    return finalizePatchResult(
      filePath,
      originalSource,
      originalSource,
      searchBlock,
      replaceBlock,
      "no-match",
      false,
    );
  }

  // Tier 1: Exact substring match
  const exactIndex = originalSource.indexOf(searchBlock);
  if (exactIndex !== -1) {
    const patchedSource =
      originalSource.slice(0, exactIndex) +
      replaceBlock +
      originalSource.slice(exactIndex + searchBlock.length);
    return finalizePatchResult(
      filePath,
      originalSource,
      patchedSource,
      searchBlock,
      replaceBlock,
      "exact",
      true,
    );
  }

  if (!fuzzyMatchEnabled) {
    return finalizePatchResult(
      filePath,
      originalSource,
      originalSource,
      searchBlock,
      replaceBlock,
      "no-match",
      false,
    );
  }

  const origLines = originalSource.split("\n");
  const searchLines = searchBlock.split("\n");
  const windowSize = searchLines.length;

  if (windowSize > origLines.length) {
    return finalizePatchResult(
      filePath,
      originalSource,
      originalSource,
      searchBlock,
      replaceBlock,
      "no-match",
      false,
    );
  }

  // Tier 2: Whitespace-normalized line match
  const normSearchLines = searchLines.map(normalizeLine);
  const normOrigLines = origLines.map(normalizeLine);

  for (let start = 0; start <= normOrigLines.length - windowSize; start += 1) {
    let allMatch = true;
    for (let offset = 0; offset < windowSize; offset += 1) {
      if (normOrigLines[start + offset] !== normSearchLines[offset]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      const replaceLines = replaceBlock.split("\n");
      const nextLines = [
        ...origLines.slice(0, start),
        ...replaceLines,
        ...origLines.slice(start + windowSize),
      ];
      const patchedSource = nextLines.join("\n");
      return finalizePatchResult(
        filePath,
        originalSource,
        patchedSource,
        searchBlock,
        replaceBlock,
        "whitespace-normalized",
        true,
      );
    }
  }

  // Tier 3: Anchor-window similarity match
  let bestStart = -1;
  let bestScore = -1;

  for (let start = 0; start <= origLines.length - windowSize; start += 1) {
    let scoreSum = 0;
    for (let offset = 0; offset < windowSize; offset += 1) {
      scoreSum += lineSimilarity(
        origLines[start + offset],
        searchLines[offset],
      );
    }
    const firstAnchorScore = lineSimilarity(origLines[start], searchLines[0]);
    const lastAnchorScore = lineSimilarity(
      origLines[start + windowSize - 1],
      searchLines[windowSize - 1],
    );
    const avgScore = scoreSum / windowSize;
    const weightedScore =
      avgScore * 0.7 + ((firstAnchorScore + lastAnchorScore) / 2) * 0.3;

    if (weightedScore > bestScore) {
      bestScore = weightedScore;
      bestStart = start;
    }
  }

  if (bestStart !== -1 && bestScore >= anchorSimilarityThreshold) {
    const replaceLines = replaceBlock.split("\n");
    const nextLines = [
      ...origLines.slice(0, bestStart),
      ...replaceLines,
      ...origLines.slice(bestStart + windowSize),
    ];
    const patchedSource = nextLines.join("\n");
    return finalizePatchResult(
      filePath,
      originalSource,
      patchedSource,
      searchBlock,
      replaceBlock,
      "anchor-window",
      true,
    );
  }

  return finalizePatchResult(
    filePath,
    originalSource,
    originalSource,
    searchBlock,
    replaceBlock,
    "no-match",
    false,
  );
}
