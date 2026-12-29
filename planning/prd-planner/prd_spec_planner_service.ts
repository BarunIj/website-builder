import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderPrdPlannerF62 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzlePrdRevisionRepository,
  DrizzleUsageLedgerRepository,
  type FeatureStateTable,
  OptimisticLockError,
  type PrdRevisionRow,
  type ProdDb,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  type CreatePrdPlannerInput,
  CreatePrdPlannerSchema,
  type GeneratePrdSpecInput,
  GeneratePrdSpecSchema,
  type GeneratedPrdSpecResult,
  PRD_PLANNER_FEATURE_ID,
  type PrdGraphEdge,
  type PrdGraphNode,
  type PrdPlannerPayload,
  type PrdPlannerRecord,
  type UpdatePrdPlannerInput,
  UpdatePrdPlannerSchema,
} from "./prd_spec_planner_contracts";

export { OptimisticLockError };

export class PrdGraphCycleError extends Error {
  readonly code = "PRD_GRAPH_CYCLE" as const;

  constructor(public readonly cyclePath: string[]) {
    super(
      `Architecture graph contains a directed cycle: ${cyclePath.join(" -> ")}.`,
    );
    this.name = "PrdGraphCycleError";
  }
}

export class PrdPlannerNotFoundError extends Error {
  readonly code = "PRD_PLANNER_NOT_FOUND" as const;

  constructor(plannerId: string) {
    super(`PRD planner '${plannerId}' not found.`);
    this.name = "PrdPlannerNotFoundError";
  }
}

export class PrdCircuitBreakerOpenError extends Error {
  readonly code = "CIRCUIT_BREAKER_OPEN" as const;

  constructor(tenantId: string) {
    super(`Circuit breaker is open for tenant '${tenantId}'.`);
    this.name = "PrdCircuitBreakerOpenError";
  }
}

export class PrdInvalidGraphError extends Error {
  readonly code = "PRD_INVALID_GRAPH" as const;

  constructor(message: string) {
    super(message);
    this.name = "PrdInvalidGraphError";
  }
}

function buildSortedAdjacency(
  nodes: readonly PrdGraphNode[],
  edges: readonly PrdGraphEdge[],
): {
  nodeMap: Map<string, PrdGraphNode>;
  sortedIds: string[];
  adjacency: Map<string, string[]>;
} {
  const nodeMap = new Map<string, PrdGraphNode>();
  for (const node of nodes) {
    if (nodeMap.has(node.id)) {
      throw new PrdInvalidGraphError(`Duplicate node id '${node.id}'.`);
    }
    nodeMap.set(node.id, node);
  }

  const adjacency = new Map<string, string[]>();
  const sortedIds = Array.from(nodeMap.keys()).sort();
  for (const id of sortedIds) {
    adjacency.set(id, []);
  }

  for (const edge of edges) {
    if (!nodeMap.has(edge.from)) {
      throw new PrdInvalidGraphError(
        `Edge references unknown source node '${edge.from}'.`,
      );
    }
    if (!nodeMap.has(edge.to)) {
      throw new PrdInvalidGraphError(
        `Edge references unknown target node '${edge.to}'.`,
      );
    }
    adjacency.get(edge.from)!.push(edge.to);
  }

  for (const neighbors of adjacency.values()) {
    neighbors.sort();
  }

  return { nodeMap, sortedIds, adjacency };
}

/**
 * Deterministic 3-color DFS directed cycle detection.
 * Returns the cycle path (e.g. ["a", "b", "a"]) if a cycle exists, else null.
 */
export function detectDirectedCycle(
  sortedIds: readonly string[],
  adjacency: ReadonlyMap<string, readonly string[]>,
): string[] | null {
  // 0 = unvisited, 1 = visiting (on current recursion stack), 2 = visited
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  for (const id of sortedIds) {
    color.set(id, 0);
  }

  const dfs = (current: string): string[] | null => {
    color.set(current, 1);
    stack.push(current);

    const neighbors = adjacency.get(current) ?? [];
    for (const next of neighbors) {
      const nextColor = color.get(next) ?? 0;
      if (nextColor === 1) {
        const cycleStart = stack.indexOf(next);
        return [...stack.slice(cycleStart), next];
      }
      if (nextColor === 0) {
        const found = dfs(next);
        if (found) return found;
      }
    }

    stack.pop();
    color.set(current, 2);
    return null;
  };

  for (const id of sortedIds) {
    if ((color.get(id) ?? 0) === 0) {
      const found = dfs(id);
      if (found) return found;
    }
  }

  return null;
}

/**
 * Deterministic DFS post-order topological sort (assumes graph is a DAG).
 */
function topologicalOrderDfs(
  sortedIds: readonly string[],
  adjacency: ReadonlyMap<string, readonly string[]>,
): string[] {
  const visited = new Set<string>();
  const postOrder: string[] = [];

  const dfs = (current: string): void => {
    visited.add(current);
    const neighbors = adjacency.get(current) ?? [];
    for (const next of neighbors) {
      if (!visited.has(next)) {
        dfs(next);
      }
    }
    postOrder.push(current);
  };

  for (const id of sortedIds) {
    if (!visited.has(id)) {
      dfs(id);
    }
  }

  return postOrder.reverse();
}

function buildPrdMarkdown(params: {
  plannerName: string;
  targetStack: string;
  prompt: string;
  nodeMap: ReadonlyMap<string, PrdGraphNode>;
  sortedIds: readonly string[];
  edges: readonly PrdGraphEdge[];
  topologicalOrder: readonly string[];
  buildNow: boolean;
}): string {
  const lines: string[] = [
    `# PRD: ${params.plannerName}`,
    "",
    "## Overview",
    "",
    `Target Stack: ${params.targetStack}`,
    "",
    params.prompt,
    "",
    "## Goals",
    "",
    `- Deliver ${params.sortedIds.length} architecture component(s) with acyclic dependency ordering.`,
    `- Maintain ${params.edges.length} explicit integration edge(s) across layers.`,
    params.buildNow
      ? "- Build Now escape hatch enabled: proceed directly to phased implementation (estimated 40% fewer restarts)."
      : "- Keep spec in structured planning mode until ready to trigger Build Now.",
    "",
    "## Architecture Graph",
    "",
    "### Nodes",
    "",
  ];

  for (const id of params.sortedIds) {
    const node = params.nodeMap.get(id)!;
    lines.push(`- \`${node.id}\` (${node.layer}): ${node.label}`);
  }

  lines.push("", "### Edges", "");
  if (params.edges.length === 0) {
    lines.push("- None");
  } else {
    const sortedEdges = [...params.edges].sort((a, b) =>
      `${a.from}|${a.to}|${a.relation}`.localeCompare(
        `${b.from}|${b.to}|${b.relation}`,
      ),
    );
    for (const edge of sortedEdges) {
      lines.push(`- \`${edge.from}\` -> \`${edge.to}\` [${edge.relation}]`);
    }
  }

  lines.push("", "## Implementation Steps", "");
  params.topologicalOrder.forEach((id, idx) => {
    const node = params.nodeMap.get(id)!;
    lines.push(
      `${idx + 1}. Implement **${node.label}** (\`${node.id}\`, layer: \`${node.layer}\`).`,
    );
  });

  if (params.buildNow) {
    lines.push(
      "",
      "## Build Now",
      "",
      "Build plan is ready for immediate execution (`buildPlanReady: true`, `estimatedRestartReductionPct: 40`).",
    );
  }

  return `${lines.join("\n")}\n`;
}

export class PrdSpecPlannerService {
  private readonly stateRepo: DrizzleFeatureStateRepository;
  private readonly revisionRepo: DrizzlePrdRevisionRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.stateRepo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderPrdPlannerF62 as unknown as FeatureStateTable,
    );
    this.revisionRepo = new DrizzlePrdRevisionRepository(db);
    this.usageRepo = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  isCircuitBreakerOpen(tenantId: string): boolean {
    return this.breaker.isOpen(tenantId);
  }

  createPlanner(
    tenantId: string,
    actorId: string,
    input: CreatePrdPlannerInput,
  ): PrdPlannerRecord {
    const startPerf = performance.now();
    const parsed = CreatePrdPlannerSchema.parse(input);
    const now = this.nowMs();
    const payload: PrdPlannerPayload = {
      name: parsed.name,
      description: parsed.description,
      targetStack: parsed.targetStack,
      defaultBuildNow: parsed.defaultBuildNow,
      createdBy: actorId,
      updatedBy: actorId,
    };

    const { row } = this.stateRepo.create({
      tenantId,
      idempotencyKey: parsed.idempotencyKey ?? crypto.randomUUID(),
      status: parsed.status,
      payload,
      nowMs: now,
    });

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: PRD_PLANNER_FEATURE_ID,
      operation: "create_planner",
      units: 1,
      latencyMs: Math.max(0, Math.round(performance.now() - startPerf)),
      statusCode: 201,
      nowMs: now,
    });

    return toFeatureRecord<PrdPlannerPayload>(row);
  }

  getPlanner(tenantId: string, id: string): PrdPlannerRecord | null {
    const row = this.stateRepo.findById(tenantId, id);
    return row ? toFeatureRecord<PrdPlannerPayload>(row) : null;
  }

  listPlanners(tenantId: string, limit = 50): PrdPlannerRecord[] {
    return this.stateRepo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<PrdPlannerPayload>(row));
  }

  updatePlanner(
    tenantId: string,
    actorId: string,
    id: string,
    input: UpdatePrdPlannerInput,
  ): PrdPlannerRecord | null {
    const startPerf = performance.now();
    const parsed = UpdatePrdPlannerSchema.parse(input);
    const existing = this.stateRepo.findById(tenantId, id);
    if (!existing) {
      return null;
    }

    const currentPayload = JSON.parse(
      existing.payloadJson,
    ) as PrdPlannerPayload;
    const nextPayload: PrdPlannerPayload = {
      name: parsed.name ?? currentPayload.name,
      description: parsed.description ?? currentPayload.description,
      targetStack: parsed.targetStack ?? currentPayload.targetStack,
      defaultBuildNow: parsed.defaultBuildNow ?? currentPayload.defaultBuildNow,
      createdBy: currentPayload.createdBy,
      updatedBy: actorId,
    };

    const now = this.nowMs();
    const updated = this.stateRepo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: nextPayload,
      nowMs: now,
    });

    if (!updated) {
      return null;
    }

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: PRD_PLANNER_FEATURE_ID,
      operation: "update_planner",
      units: 1,
      latencyMs: Math.max(0, Math.round(performance.now() - startPerf)),
      statusCode: 200,
      nowMs: now,
    });

    return toFeatureRecord<PrdPlannerPayload>(updated);
  }

  deletePlanner(tenantId: string, actorId: string, id: string): boolean {
    const startPerf = performance.now();
    const now = this.nowMs();
    const deleted = this.stateRepo.softDelete({
      tenantId,
      id,
      nowMs: now,
    });

    if (deleted) {
      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: PRD_PLANNER_FEATURE_ID,
        operation: "delete_planner",
        units: 1,
        latencyMs: Math.max(0, Math.round(performance.now() - startPerf)),
        statusCode: 200,
        nowMs: now,
      });
    }

    return deleted;
  }

  listRevisions(
    tenantId: string,
    plannerId: string,
    limit = 200,
  ): PrdRevisionRow[] {
    return this.revisionRepo.listByPlanner(tenantId, plannerId, limit);
  }

  generateSpec(
    tenantId: string,
    actorId: string,
    plannerId: string,
    input: GeneratePrdSpecInput,
  ): GeneratedPrdSpecResult {
    if (this.breaker.isOpen(tenantId)) {
      throw new PrdCircuitBreakerOpenError(tenantId);
    }

    const startPerf = performance.now();
    const now = this.nowMs();

    let parsed: ReturnType<typeof GeneratePrdSpecSchema.parse>;
    try {
      parsed = GeneratePrdSpecSchema.parse(input);
    } catch (error) {
      this.breaker.recordFailure(tenantId);
      throw error;
    }

    const planner = this.getPlanner(tenantId, plannerId);
    if (!planner) {
      throw new PrdPlannerNotFoundError(plannerId);
    }

    let graph: ReturnType<typeof buildSortedAdjacency>;
    try {
      graph = buildSortedAdjacency(parsed.nodes, parsed.edges);
    } catch (error) {
      this.breaker.recordFailure(tenantId);
      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: PRD_PLANNER_FEATURE_ID,
        operation: "generate_spec",
        units: 1,
        latencyMs: Math.max(0, Math.round(performance.now() - startPerf)),
        statusCode: 400,
        nowMs: now,
      });
      throw error;
    }

    const cyclePath = detectDirectedCycle(graph.sortedIds, graph.adjacency);
    if (cyclePath) {
      this.breaker.recordFailure(tenantId);
      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: PRD_PLANNER_FEATURE_ID,
        operation: "generate_spec",
        units: 1,
        latencyMs: Math.max(0, Math.round(performance.now() - startPerf)),
        statusCode: 422,
        nowMs: now,
      });
      throw new PrdGraphCycleError(cyclePath);
    }

    const topologicalOrder = topologicalOrderDfs(
      graph.sortedIds,
      graph.adjacency,
    );
    const markdown = buildPrdMarkdown({
      plannerName: planner.payload.name,
      targetStack: planner.payload.targetStack,
      prompt: parsed.prompt,
      nodeMap: graph.nodeMap,
      sortedIds: graph.sortedIds,
      edges: parsed.edges,
      topologicalOrder,
      buildNow: parsed.buildNow,
    });
    const markdownBytes = Buffer.byteLength(markdown, "utf8");
    const specSha256 = crypto
      .createHash("sha256")
      .update(markdown, "utf8")
      .digest("hex");

    const latencyMs = Math.max(0, Math.round(performance.now() - startPerf));
    const revision = this.revisionRepo.record({
      tenantId,
      plannerId,
      nodeCount: parsed.nodes.length,
      edgeCount: parsed.edges.length,
      buildNowTriggered: parsed.buildNow,
      markdownBytes,
      specSha256,
      nowMs: now,
    });

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: PRD_PLANNER_FEATURE_ID,
      operation: parsed.buildNow ? "generate_spec_build_now" : "generate_spec",
      units: Math.max(1, parsed.nodes.length),
      latencyMs,
      statusCode: 200,
      nowMs: now,
    });

    this.breaker.recordSuccess(tenantId);

    return {
      plannerId,
      revision,
      markdown,
      markdownBytes,
      specSha256,
      nodeCount: parsed.nodes.length,
      edgeCount: parsed.edges.length,
      topologicalOrder,
      buildPlanReady: parsed.buildNow,
      estimatedRestartReductionPct: parsed.buildNow ? 40 : 0,
      latencyMs,
    };
  }
}
