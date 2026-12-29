import crypto from "node:crypto";
import path from "node:path";
import type { RepoFileInput } from "./smart_repo_map_pruner_schema";

export interface RankedFileSlice {
  path: string;
  score: number;
  estimatedTokens: number;
  inDegree: number;
  outDegree: number;
  matchedSymbols: string[];
  usedDynamicFallback: boolean;
  sliceSha256: string;
}

export interface ContextPackPlan {
  selectedSlices: RankedFileSlice[];
  totalFiles: number;
  selectedFiles: number;
  tokenBudget: number;
  usedTokens: number;
  fallbackUsed: boolean;
  cyclesDetected: string[][];
  packSha256: string;
}

const STATIC_IMPORT_RE =
  /(?:import\s+(?:[\s\S]*?\s+from\s+)?|export\s+[\s\S]*?\s+from\s+|require\s*\()\s*["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /import\s*\(\s*[^"')\s][^)]*\)/g;
const EXPORT_SYMBOL_RE =
  /export\s+(?:async\s+)?(?:function|class|const|let|type|interface|enum)\s+([A-Za-z0-9_]+)/g;

export function estimateFileTokens(content: string): number {
  return Math.max(1, Math.ceil(content.length / 4));
}

export function extractSymbols(file: RepoFileInput): string[] {
  const symbols = new Set<string>(file.exports ?? []);
  EXPORT_SYMBOL_RE.lastIndex = 0;
  let m: RegExpExecArray | null = EXPORT_SYMBOL_RE.exec(file.content);
  while (m !== null) {
    if (m[1]) {
      symbols.add(m[1]);
    }
    m = EXPORT_SYMBOL_RE.exec(file.content);
  }
  return Array.from(symbols).sort();
}

function resolveImportTarget(
  fromPath: string,
  specifier: string,
  knownPaths: Set<string>,
): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const baseDir = path.posix.dirname(fromPath);
  const raw = path.posix.normalize(path.posix.join(baseDir, specifier));
  const candidates = [
    raw,
    `${raw}.ts`,
    `${raw}.tsx`,
    `${raw}.js`,
    `${raw}/index.ts`,
    `${raw}/index.tsx`,
  ];
  for (const c of candidates) {
    if (knownPaths.has(c)) {
      return c;
    }
  }
  return null;
}

export function detectImportCycles(
  adjacency: Map<string, string[]>,
): string[][] {
  const visited = new Set<string>();
  const stack = new Set<string>();
  const cycles: string[][] = [];

  const dfs = (node: string, trail: string[]) => {
    visited.add(node);
    stack.add(node);
    for (const next of adjacency.get(node) ?? []) {
      if (!visited.has(next)) {
        dfs(next, [...trail, next]);
      } else if (stack.has(next)) {
        const idx = trail.indexOf(next);
        if (idx >= 0) {
          cycles.push([...trail.slice(idx), next]);
        }
      }
    }
    stack.delete(node);
  };

  for (const node of adjacency.keys()) {
    if (!visited.has(node)) {
      dfs(node, [node]);
    }
  }
  return cycles;
}

export function buildRankedContextPack(params: {
  query: string;
  files: RepoFileInput[];
  tokenBudget: number;
  enableDynamicSymbolFallback: boolean;
}): ContextPackPlan {
  const knownPaths = new Set(params.files.map((f) => f.path));
  const adjacency = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  const dynamicFiles = new Set<string>();

  for (const file of params.files) {
    adjacency.set(file.path, []);
    inDegree.set(file.path, 0);
  }

  for (const file of params.files) {
    STATIC_IMPORT_RE.lastIndex = 0;
    const targets = new Set<string>();
    let m: RegExpExecArray | null = STATIC_IMPORT_RE.exec(file.content);
    while (m !== null) {
      if (m[1]) {
        const resolved = resolveImportTarget(file.path, m[1], knownPaths);
        if (resolved && resolved !== file.path) {
          targets.add(resolved);
        }
      }
      m = STATIC_IMPORT_RE.exec(file.content);
    }
    const targetList = Array.from(targets).sort();
    adjacency.set(file.path, targetList);
    for (const t of targetList) {
      inDegree.set(t, (inDegree.get(t) ?? 0) + 1);
    }

    DYNAMIC_IMPORT_RE.lastIndex = 0;
    if (DYNAMIC_IMPORT_RE.test(file.content)) {
      dynamicFiles.add(file.path);
    }
  }

  const cyclesDetected = detectImportCycles(adjacency);
  const queryTerms = params.query
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);

  let fallbackUsed = false;
  const ranked: RankedFileSlice[] = params.files.map((file) => {
    const symbols = extractSymbols(file);
    const lowerPath = file.path.toLowerCase();
    const matchedSymbols: string[] = [];
    let lexicalScore = 0;

    for (const term of queryTerms) {
      if (lowerPath.includes(term)) {
        lexicalScore += 3;
      }
      for (const sym of symbols) {
        if (sym.toLowerCase().includes(term)) {
          lexicalScore += 5;
          if (!matchedSymbols.includes(sym)) {
            matchedSymbols.push(sym);
          }
        }
      }
    }

    const isDynamic = dynamicFiles.has(file.path);
    const usedDynamicFallback =
      isDynamic &&
      params.enableDynamicSymbolFallback &&
      matchedSymbols.length > 0;
    if (usedDynamicFallback) {
      fallbackUsed = true;
    }

    const inDeg = inDegree.get(file.path) ?? 0;
    const outDeg = (adjacency.get(file.path) ?? []).length;
    const centralityScore = inDeg * 2.5 + outDeg * 0.5;
    const score = Number(
      (lexicalScore + centralityScore + (usedDynamicFallback ? 4 : 0)).toFixed(
        2,
      ),
    );

    const sliceSha256 = crypto
      .createHash("sha256")
      .update(`${file.path}\0${file.content}`)
      .digest("hex");

    return {
      path: file.path,
      score,
      estimatedTokens: estimateFileTokens(file.content),
      inDegree: inDeg,
      outDegree: outDeg,
      matchedSymbols,
      usedDynamicFallback,
      sliceSha256,
    };
  });

  ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  const selectedSlices: RankedFileSlice[] = [];
  let usedTokens = 0;
  for (const slice of ranked) {
    if (usedTokens + slice.estimatedTokens <= params.tokenBudget) {
      selectedSlices.push(slice);
      usedTokens += slice.estimatedTokens;
    }
  }
  if (selectedSlices.length === 0 && ranked[0]) {
    selectedSlices.push(ranked[0]);
    usedTokens = ranked[0].estimatedTokens;
  }

  const packSha256 = crypto
    .createHash("sha256")
    .update(selectedSlices.map((s) => `${s.path}:${s.sliceSha256}`).join("\n"))
    .digest("hex");

  return {
    selectedSlices,
    totalFiles: params.files.length,
    selectedFiles: selectedSlices.length,
    tokenBudget: params.tokenBudget,
    usedTokens,
    fallbackUsed,
    cyclesDetected,
    packSha256,
  };
}
