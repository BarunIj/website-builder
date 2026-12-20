import type { GraphEdgeRow } from "../../src/server/prod/db_repositories";
import { sha256Checksum } from "../../src/server/prod/runtime_primitives";

export interface MultiHopTraversalParams {
  seedEntities: string[];
  maxHops: number;
  decayFactor: number;
  topK: number;
}

export interface RankedGraphEntity {
  entity: string;
  score: number;
  minHop: number;
  paths: string[][];
}

export interface MultiHopTraversalResult {
  seedEntities: string[];
  maxHops: number;
  decayFactor: number;
  topK: number;
  rankedEntities: RankedGraphEntity[];
  edgesVisited: number;
  contextSummary: string;
  queryDigestSha256: string;
}

interface AdjacencyEntry {
  neighbor: string;
  relation: string;
  weight: number;
  direction: "out" | "in";
}

interface BfsNode {
  entity: string;
  hop: number;
  path: string[];
}

const MAX_PATHS_PER_ENTITY = 5;

function roundScore(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Deterministic BFS multi-hop graph traversal supporting directed and reverse
 * neighborhood discovery, cycle-safe visited tracking, and hop-decayed relevance
 * scoring (`weight * decay^(hop - 1)`).
 */
export function traverseMultiHopGraph(
  edges: readonly GraphEdgeRow[],
  params: MultiHopTraversalParams,
): MultiHopTraversalResult {
  const maxHops = Math.max(1, Math.min(4, Math.trunc(params.maxHops)));
  const decayFactor = Math.max(0.1, Math.min(1, params.decayFactor));
  const topK = Math.max(1, Math.min(50, Math.trunc(params.topK)));

  const normalizedSeeds = Array.from(
    new Set(
      params.seedEntities
        .map((entity) => entity.trim())
        .filter((entity) => entity.length > 0),
    ),
  );
  const seedSet = new Set(normalizedSeeds);

  const adjacency = new Map<string, AdjacencyEntry[]>();
  const addAdjacency = (from: string, entry: AdjacencyEntry): void => {
    const bucket = adjacency.get(from);
    if (bucket) {
      bucket.push(entry);
    } else {
      adjacency.set(from, [entry]);
    }
  };

  for (const edge of edges) {
    const src = edge.sourceEntity.trim();
    const tgt = edge.targetEntity.trim();
    if (!src || !tgt) {
      continue;
    }
    const weight =
      Number.isFinite(edge.weight) && edge.weight > 0 ? edge.weight : 0;
    addAdjacency(src, {
      neighbor: tgt,
      relation: edge.relation,
      weight,
      direction: "out",
    });
    if (src !== tgt) {
      addAdjacency(tgt, {
        neighbor: src,
        relation: edge.relation,
        weight,
        direction: "in",
      });
    }
  }

  const minHopByEntity = new Map<string, number>();
  const scoreByEntity = new Map<string, number>();
  const pathsByEntity = new Map<string, string[][]>();
  const seenPathKeys = new Map<string, Set<string>>();
  const seenEdgeContributions = new Set<string>();
  const queue: BfsNode[] = [];
  let edgesVisited = 0;

  for (const seed of normalizedSeeds) {
    minHopByEntity.set(seed, 0);
    queue.push({ entity: seed, hop: 0, path: [seed] });
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    if (!current || current.hop >= maxHops) {
      continue;
    }

    const neighbors = adjacency.get(current.entity);
    if (!neighbors) {
      continue;
    }

    const nextHop = current.hop + 1;
    const decayMultiplier = Math.pow(decayFactor, nextHop - 1);

    for (const entry of neighbors) {
      const { neighbor, relation, weight, direction } = entry;

      // Cycle guard: never loop back into the current path or seed entities.
      if (current.path.includes(neighbor) || seedSet.has(neighbor)) {
        continue;
      }

      const existingMinHop = minHopByEntity.get(neighbor);
      if (existingMinHop !== undefined && existingMinHop < nextHop) {
        continue;
      }

      const edgeKey = `${current.entity}|${direction}|${relation}|${neighbor}`;
      if (seenEdgeContributions.has(edgeKey)) {
        continue;
      }
      seenEdgeContributions.add(edgeKey);
      edgesVisited += 1;

      const contribution = weight * decayMultiplier;
      scoreByEntity.set(
        neighbor,
        (scoreByEntity.get(neighbor) ?? 0) + contribution,
      );

      const nextPath = [...current.path, neighbor];
      const pathKey = nextPath.join("->");
      let entityPathKeys = seenPathKeys.get(neighbor);
      if (!entityPathKeys) {
        entityPathKeys = new Set<string>();
        seenPathKeys.set(neighbor, entityPathKeys);
      }
      if (!entityPathKeys.has(pathKey)) {
        entityPathKeys.add(pathKey);
        const storedPaths = pathsByEntity.get(neighbor) ?? [];
        if (storedPaths.length < MAX_PATHS_PER_ENTITY) {
          storedPaths.push(nextPath);
          pathsByEntity.set(neighbor, storedPaths);
        }
      }

      if (existingMinHop === undefined) {
        minHopByEntity.set(neighbor, nextHop);
        queue.push({ entity: neighbor, hop: nextHop, path: nextPath });
      }
    }
  }

  const rankedEntities: RankedGraphEntity[] = Array.from(
    scoreByEntity.entries(),
  )
    .map(([entity, score]) => ({
      entity,
      score: roundScore(score),
      minHop: minHopByEntity.get(entity) ?? maxHops,
      paths: pathsByEntity.get(entity) ?? [],
    }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.minHop !== b.minHop) return a.minHop - b.minHop;
      return a.entity.localeCompare(b.entity);
    })
    .slice(0, topK);

  const contextSummary =
    rankedEntities.length === 0
      ? `No multi-hop context found for seeds [${normalizedSeeds.join(", ")}] within ${maxHops} hop(s).`
      : `Enriched ${rankedEntities.length} entities from seeds [${normalizedSeeds.join(", ")}] (maxHops=${maxHops}, decay=${decayFactor}): ${rankedEntities
          .map((item) => `${item.entity}(h=${item.minHop},s=${item.score})`)
          .join(", ")}.`;

  const queryDigestSha256 = sha256Checksum({
    seedEntities: normalizedSeeds,
    maxHops,
    decayFactor,
    topK,
    edgeCount: edges.length,
    ranked: rankedEntities.map((item) => ({
      entity: item.entity,
      score: item.score,
      minHop: item.minHop,
    })),
  });

  return {
    seedEntities: normalizedSeeds,
    maxHops,
    decayFactor,
    topK,
    rankedEntities,
    edgesVisited,
    contextSummary,
    queryDigestSha256,
  };
}
