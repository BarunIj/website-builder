import { sha256Checksum } from "../../src/server/prod/runtime_primitives";
import type {
  R38FileDiffInput,
  R38TargetModel,
} from "./r38_multi_model_coding_router_diffs_schema";

export const R38_POOL_UNAVAILABLE_CODE = "OWN13_R38_POOL_UNAVAILABLE" as const;

const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 16;
const CONTEXT_LINES = 3;

export class R38PoolUnavailableError extends Error {
  readonly code = R38_POOL_UNAVAILABLE_CODE;

  constructor(
    message = `${R38_POOL_UNAVAILABLE_CODE}: Multi-model coding router pool is currently unavailable.`,
  ) {
    super(message);
    this.name = "R38PoolUnavailableError";
  }
}

export interface R38DiffHunk {
  path: string;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  addedLines: number;
  removedLines: number;
  lines: string[];
  hunkChecksum: string;
}

export interface R38PoolDispatchRequest {
  tenantId: string;
  prompt: string;
  targetModel: R38TargetModel;
  files: readonly R38FileDiffInput[];
  maxConcurrency: number;
  simulateDegraded?: boolean;
}

export interface R38PoolDispatchResult {
  targetModel: R38TargetModel;
  cacheKey: string;
  effectiveConcurrency: number;
  backpressureClamped: boolean;
  batchesProcessed: number;
  hunks: R38DiffHunk[];
  totalAddedLines: number;
  totalRemovedLines: number;
  unifiedDiff: string;
  diffChecksum: string;
}

export interface R38PoolAdapter {
  computeCacheKey(params: {
    targetModel: R38TargetModel;
    prompt: string;
    files: readonly R38FileDiffInput[];
  }): string;
  dispatch(request: R38PoolDispatchRequest): R38PoolDispatchResult;
}

function splitLines(content: string): string[] {
  if (content.length === 0) {
    return [];
  }
  return content.split("\n");
}

export function computeDeterministicFileHunk(
  file: R38FileDiffInput,
): R38DiffHunk {
  const oldLinesAll = splitLines(file.originalContent);
  const newLinesAll = splitLines(file.patchedContent);

  let prefixLen = 0;
  const minLen = Math.min(oldLinesAll.length, newLinesAll.length);
  while (
    prefixLen < minLen &&
    oldLinesAll[prefixLen] === newLinesAll[prefixLen]
  ) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < oldLinesAll.length - prefixLen &&
    suffixLen < newLinesAll.length - prefixLen &&
    oldLinesAll[oldLinesAll.length - 1 - suffixLen] ===
      newLinesAll[newLinesAll.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const removedSlice = oldLinesAll.slice(
    prefixLen,
    oldLinesAll.length - suffixLen,
  );
  const addedSlice = newLinesAll.slice(
    prefixLen,
    newLinesAll.length - suffixLen,
  );

  if (removedSlice.length === 0 && addedSlice.length === 0) {
    const header = "@@ -0,0 +0,0 @@";
    const lines: string[] = [];
    return {
      path: file.path,
      header,
      oldStart: 0,
      oldLines: 0,
      newStart: 0,
      newLines: 0,
      addedLines: 0,
      removedLines: 0,
      lines,
      hunkChecksum: sha256Checksum({ path: file.path, header, lines }),
    };
  }

  const contextStart = Math.max(0, prefixLen - CONTEXT_LINES);
  const leadingContext = oldLinesAll.slice(contextStart, prefixLen);
  const trailingContextEnd = Math.min(
    oldLinesAll.length,
    oldLinesAll.length - suffixLen + CONTEXT_LINES,
  );
  const trailingContext = oldLinesAll.slice(
    oldLinesAll.length - suffixLen,
    trailingContextEnd,
  );

  const oldLineCount =
    leadingContext.length + removedSlice.length + trailingContext.length;
  const newLineCount =
    leadingContext.length + addedSlice.length + trailingContext.length;
  const oldStart = oldLineCount === 0 ? 0 : contextStart + 1;
  const newStart = newLineCount === 0 ? 0 : contextStart + 1;

  const header = `@@ -${oldStart},${oldLineCount} +${newStart},${newLineCount} @@`;
  const lines: string[] = [
    ...leadingContext.map((line) => ` ${line}`),
    ...removedSlice.map((line) => `-${line}`),
    ...addedSlice.map((line) => `+${line}`),
    ...trailingContext.map((line) => ` ${line}`),
  ];

  return {
    path: file.path,
    header,
    oldStart,
    oldLines: oldLineCount,
    newStart,
    newLines: newLineCount,
    addedLines: addedSlice.length,
    removedLines: removedSlice.length,
    lines,
    hunkChecksum: sha256Checksum({ path: file.path, header, lines }),
  };
}

function formatUnifiedDiff(hunks: readonly R38DiffHunk[]): string {
  return hunks
    .map((hunk) => {
      const headerBlock = [
        `--- a/${hunk.path}`,
        `+++ b/${hunk.path}`,
        hunk.header,
      ];
      return [...headerBlock, ...hunk.lines].join("\n");
    })
    .join("\n");
}

export class DefaultR38PoolAdapter implements R38PoolAdapter {
  computeCacheKey(params: {
    targetModel: R38TargetModel;
    prompt: string;
    files: readonly R38FileDiffInput[];
  }): string {
    return sha256Checksum({
      targetModel: params.targetModel,
      prompt: params.prompt,
      files: params.files,
    });
  }

  dispatch(request: R38PoolDispatchRequest): R38PoolDispatchResult {
    if (request.simulateDegraded === true) {
      throw new R38PoolUnavailableError();
    }

    const clampedLimit = Math.max(
      MIN_CONCURRENCY,
      Math.min(MAX_CONCURRENCY, Math.trunc(request.maxConcurrency)),
    );
    const effectiveConcurrency = Math.max(
      MIN_CONCURRENCY,
      Math.min(clampedLimit, request.files.length),
    );
    const backpressureClamped =
      request.files.length > clampedLimit ||
      request.maxConcurrency > MAX_CONCURRENCY;

    const hunks: R38DiffHunk[] = [];
    let batchesProcessed = 0;

    for (let idx = 0; idx < request.files.length; idx += clampedLimit) {
      const batch = request.files.slice(idx, idx + clampedLimit);
      batchesProcessed += 1;
      for (const file of batch) {
        hunks.push(computeDeterministicFileHunk(file));
      }
    }

    let totalAddedLines = 0;
    let totalRemovedLines = 0;
    for (const hunk of hunks) {
      totalAddedLines += hunk.addedLines;
      totalRemovedLines += hunk.removedLines;
    }

    const cacheKey = this.computeCacheKey({
      targetModel: request.targetModel,
      prompt: request.prompt,
      files: request.files,
    });
    const unifiedDiff = formatUnifiedDiff(hunks);
    const diffChecksum = sha256Checksum({
      cacheKey,
      hunks: hunks.map((h) => ({ path: h.path, hunkChecksum: h.hunkChecksum })),
    });

    return {
      targetModel: request.targetModel,
      cacheKey,
      effectiveConcurrency,
      backpressureClamped,
      batchesProcessed,
      hunks,
      totalAddedLines,
      totalRemovedLines,
      unifiedDiff,
      diffChecksum,
    };
  }
}
