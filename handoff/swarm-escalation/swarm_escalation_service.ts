import { websiteBuilderSwarmEscalationF67 } from "../../src/db/prod_schema";
import {
  DrizzleEscalationHandoffRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type EscalationHandoffRow,
  type FeatureRecord,
  type FeatureStateTable,
  OptimisticLockError,
  type ProdDb,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import {
  TenantCircuitBreaker,
  sha256Checksum,
} from "../../src/server/prod/runtime_primitives";
import {
  type CreateEscalationInput,
  type CreateEscalationResult,
  type EscalationPayload,
  type HandoffExecutionResult,
  type McpHandoffManifest,
  R36_F67_FEATURE_ID,
  SwarmEscalationAccessDeniedError,
  SwarmEscalationNotFoundError,
  SwarmEscalationValidationError,
  type SwarmEscalationServiceOptions,
  type TriggerHandoffInput,
  type UpdateEscalationInput,
} from "./swarm_escalation_contracts";

export { OptimisticLockError };

const DEFAULT_TARGET_SWARM = "r11_autonomous_swarm";
const DEFAULT_GIT_REF = "refs/heads/main";
const DEFAULT_MCP_SERVER_ID = "mcp-r11-swarm-bridge";
const DEFAULT_MCP_ENDPOINT = "mcp://r11-autonomous-swarm/handoff";

function assertNonEmptyString(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new SwarmEscalationValidationError(`${fieldName} must be non-empty.`);
  }
  return trimmed;
}

function measureLatencyMs(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

export class SwarmEscalationService {
  private readonly nowMs: () => number;
  private readonly stateRepo: DrizzleFeatureStateRepository;
  private readonly handoffRepo: DrizzleEscalationHandoffRepository;
  private readonly ledgerRepo: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;

  constructor(db: ProdDb, options: SwarmEscalationServiceOptions = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.stateRepo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderSwarmEscalationF67 as unknown as FeatureStateTable,
    );
    this.handoffRepo = new DrizzleEscalationHandoffRepository(db);
    this.ledgerRepo = new DrizzleUsageLedgerRepository(db);
    this.circuitBreaker =
      options.circuitBreaker ??
      new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createEscalation(
    tenantId: string,
    actorId: string,
    input: CreateEscalationInput,
  ): CreateEscalationResult {
    const startedAt = performance.now();
    const safeTenantId = assertNonEmptyString(tenantId, "tenantId");
    const safeActorId = assertNonEmptyString(actorId, "actorId");
    const name = assertNonEmptyString(input.name, "name");
    const idempotencyKey = assertNonEmptyString(
      input.idempotencyKey,
      "idempotencyKey",
    );
    const projectId = assertNonEmptyString(input.projectId, "projectId");
    const repoId = assertNonEmptyString(input.repoId, "repoId");

    const payload: EscalationPayload = {
      name,
      projectId,
      repoId,
      targetSwarm: input.targetSwarm ?? DEFAULT_TARGET_SWARM,
      prdMarkdown: input.prdMarkdown,
      astMap: input.astMap,
      gitRef: input.gitRef ?? DEFAULT_GIT_REF,
      mcpServerId: input.mcpServerId ?? DEFAULT_MCP_SERVER_ID,
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      handoffCount: 0,
    };

    const now = this.nowMs();
    const { row, deduplicated } = this.stateRepo.create({
      tenantId: safeTenantId,
      idempotencyKey,
      status: input.status ?? "ready",
      payload,
      nowMs: now,
    });

    this.ledgerRepo.record({
      tenantId: safeTenantId,
      actorId: safeActorId,
      featureId: R36_F67_FEATURE_ID,
      operation: "create_escalation",
      units: deduplicated ? 0 : 1,
      latencyMs: measureLatencyMs(startedAt),
      statusCode: deduplicated ? 200 : 201,
      nowMs: now,
    });

    return {
      record: toFeatureRecord<EscalationPayload>(row),
      replayed: deduplicated,
    };
  }

  getEscalation(
    tenantId: string,
    escalationId: string,
  ): FeatureRecord<EscalationPayload> | null {
    const row = this.stateRepo.findById(tenantId, escalationId);
    if (!row) return null;
    return toFeatureRecord<EscalationPayload>(row);
  }

  listEscalations(
    tenantId: string,
    limit = 50,
  ): FeatureRecord<EscalationPayload>[] {
    return this.stateRepo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<EscalationPayload>(row));
  }

  updateEscalation(
    tenantId: string,
    actorId: string,
    escalationId: string,
    input: UpdateEscalationInput,
  ): FeatureRecord<EscalationPayload> | null {
    const startedAt = performance.now();
    const existing = this.stateRepo.findById(tenantId, escalationId);
    if (!existing) {
      return null;
    }

    const currentRecord = toFeatureRecord<EscalationPayload>(existing);
    const nextPayload: EscalationPayload = {
      ...currentRecord.payload,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.targetSwarm !== undefined
        ? { targetSwarm: input.targetSwarm }
        : {}),
      ...(input.prdMarkdown !== undefined
        ? { prdMarkdown: input.prdMarkdown }
        : {}),
      ...(input.astMap !== undefined ? { astMap: input.astMap } : {}),
      ...(input.gitRef !== undefined ? { gitRef: input.gitRef } : {}),
      ...(input.mcpServerId !== undefined
        ? { mcpServerId: input.mcpServerId }
        : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
    };

    const now = this.nowMs();
    const updatedRow = this.stateRepo.updateWithOptimisticLock({
      tenantId,
      id: escalationId,
      expectedVersion: input.expectedVersion,
      status: input.status,
      payload: nextPayload,
      nowMs: now,
    });
    if (!updatedRow) {
      return null;
    }

    this.ledgerRepo.record({
      tenantId,
      actorId,
      featureId: R36_F67_FEATURE_ID,
      operation: "update_escalation",
      units: 1,
      latencyMs: measureLatencyMs(startedAt),
      statusCode: 200,
      nowMs: now,
    });

    return toFeatureRecord<EscalationPayload>(updatedRow);
  }

  deleteEscalation(
    tenantId: string,
    actorId: string,
    escalationId: string,
  ): boolean {
    const startedAt = performance.now();
    const now = this.nowMs();
    const deleted = this.stateRepo.softDelete({
      tenantId,
      id: escalationId,
      nowMs: now,
    });

    if (deleted) {
      this.ledgerRepo.record({
        tenantId,
        actorId,
        featureId: R36_F67_FEATURE_ID,
        operation: "delete_escalation",
        units: 1,
        latencyMs: measureLatencyMs(startedAt),
        statusCode: 200,
        nowMs: now,
      });
    }

    return deleted;
  }

  listHandoffs(
    tenantId: string,
    escalationId: string,
    limit = 200,
  ): EscalationHandoffRow[] {
    return this.handoffRepo.listByEscalation(tenantId, escalationId, limit);
  }

  triggerHandoff(
    tenantId: string,
    actorId: string,
    escalationId: string,
    input: TriggerHandoffInput,
  ): HandoffExecutionResult {
    const startedAt = performance.now();
    const now = this.nowMs();

    // Enforce R22 repo ACL before exposing escalation bundle or dispatching handoff.
    if (input.actorRole === "viewer") {
      this.ledgerRepo.record({
        tenantId,
        actorId,
        featureId: R36_F67_FEATURE_ID,
        operation: "trigger_handoff",
        units: 0,
        latencyMs: measureLatencyMs(startedAt),
        statusCode: 403,
        nowMs: now,
      });
      throw new SwarmEscalationAccessDeniedError(
        input.actorRole,
        tenantId,
        escalationId,
      );
    }

    const existing = this.stateRepo.findById(tenantId, escalationId);
    if (!existing) {
      this.ledgerRepo.record({
        tenantId,
        actorId,
        featureId: R36_F67_FEATURE_ID,
        operation: "trigger_handoff",
        units: 0,
        latencyMs: measureLatencyMs(startedAt),
        statusCode: 404,
        nowMs: now,
      });
      throw new SwarmEscalationNotFoundError(tenantId, escalationId);
    }

    const currentRecord = toFeatureRecord<EscalationPayload>(existing);
    const targetSwarm = input.targetSwarm ?? currentRecord.payload.targetSwarm;
    const prdMarkdown =
      input.prdMarkdownOverride ?? currentRecord.payload.prdMarkdown;
    const astMap = input.astMapOverride ?? currentRecord.payload.astMap;
    const gitRef = input.gitRefOverride ?? currentRecord.payload.gitRef;
    const mcpEndpoint = input.mcpEndpoint ?? DEFAULT_MCP_ENDPOINT;

    const prdIncluded = prdMarkdown.trim().length > 0;
    const astNodeCount = Object.keys(astMap).length;
    const astMapIncluded = astNodeCount > 0;

    const prdSha256 = sha256Checksum(prdMarkdown);
    const astMapSha256 = sha256Checksum(astMap);

    const manifestCore = {
      protocolVersion: "mcp-handoff/1.0" as const,
      featureId: R36_F67_FEATURE_ID as typeof R36_F67_FEATURE_ID,
      escalationId,
      tenantId,
      actorId,
      targetSwarm,
      mcpServerId: currentRecord.payload.mcpServerId,
      mcpEndpoint,
      gitBundle: {
        format: "git-bundle-v2" as const,
        repoId: currentRecord.payload.repoId,
        gitRef,
        ...(input.baseCommit !== undefined
          ? { baseCommit: input.baseCommit }
          : {}),
        includeDiffSummary: input.includeDiffSummary ?? true,
      },
      contextExport: {
        prdIncluded,
        prdCharCount: prdMarkdown.length,
        prdSha256,
        astMapIncluded,
        astNodeCount,
        astMapSha256,
      },
      createdAt: now,
    };

    const bundleSha256 = sha256Checksum(manifestCore);
    const manifest: McpHandoffManifest = {
      ...manifestCore,
      bundleSha256,
    };

    let degraded = false;
    let circuitOpen = this.circuitBreaker.isOpen(tenantId);
    let fallbackReason: string | null = null;
    let statusCode = 200;

    if (circuitOpen) {
      degraded = true;
      fallbackReason = "CIRCUIT_OPEN_DEGRADED_MANIFEST_QUEUED";
      statusCode = 503;
    } else if (input.simulateFailure) {
      degraded = true;
      circuitOpen = this.circuitBreaker.recordFailure(tenantId);
      fallbackReason = circuitOpen
        ? "SWARM_DISPATCH_FAILED_CIRCUIT_OPENED"
        : "SWARM_DISPATCH_FAILED_FALLBACK_QUEUED";
      statusCode = 502;
    } else {
      this.circuitBreaker.recordSuccess(tenantId);
    }

    const latencyMs = measureLatencyMs(startedAt);

    const handoff = this.handoffRepo.record({
      tenantId,
      escalationId,
      targetSwarm,
      prdIncluded,
      astMapIncluded,
      latencyMs,
      bundleSha256,
      nowMs: now,
    });

    this.ledgerRepo.record({
      tenantId,
      actorId,
      featureId: R36_F67_FEATURE_ID,
      operation: "trigger_handoff",
      units: degraded ? 0 : 1,
      latencyMs,
      statusCode,
      nowMs: now,
    });

    const updatedPayload: EscalationPayload = {
      ...currentRecord.payload,
      targetSwarm,
      gitRef,
      handoffCount: (currentRecord.payload.handoffCount ?? 0) + 1,
      lastHandoffBundleSha256: bundleSha256,
      lastHandoffAt: now,
    };

    const updatedRow = this.stateRepo.updateWithOptimisticLock({
      tenantId,
      id: escalationId,
      expectedVersion: currentRecord.version,
      status: degraded ? "degraded" : "handed_off",
      payload: updatedPayload,
      nowMs: now,
    });

    if (!updatedRow) {
      throw new SwarmEscalationNotFoundError(tenantId, escalationId);
    }

    return {
      escalation: toFeatureRecord<EscalationPayload>(updatedRow),
      handoff,
      manifest,
      degraded,
      circuitOpen,
      fallbackReason,
      latencyMs,
    };
  }
}
