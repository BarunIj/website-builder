import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderSmartRepoMapPrunerF46 } from "../../src/db/prod_schema";
import {
  DrizzleContextPackRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  toFeatureRecord,
  type ContextPackRow,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  buildRankedContextPack,
  type ContextPackPlan,
} from "./smart_repo_map_pruner_adapter";
import {
  CreateRepoMapSchema,
  PackContextSchema,
  UpdateRepoMapSchema,
  type CreateRepoMapInput,
  type PackContextInput,
  type RepoMapPayload,
  type UpdateRepoMapInput,
} from "./smart_repo_map_pruner_schema";

export { OptimisticLockError };

export class RepoMapNotFoundError extends Error {
  readonly code = "REPO_MAP_NOT_FOUND";
  constructor(id: string) {
    super(`Repo map '${id}' was not found for this tenant.`);
    this.name = "RepoMapNotFoundError";
  }
}

export interface PackContextResult {
  pack: ContextPackRow;
  plan: ContextPackPlan;
  latencyMs: number;
  sloMet: boolean;
  replayed: boolean;
}

export class SmartRepoMapPrunerService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly packs: DrizzleContextPackRepository;
  private readonly usage: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderSmartRepoMapPrunerF46 as unknown as FeatureStateTable,
    );
    this.packs = new DrizzleContextPackRepository(db);
    this.usage = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createRepoMap(
    tenantId: string,
    actorId: string,
    rawInput: CreateRepoMapInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<RepoMapPayload>; replayed: boolean } {
    const parsed = CreateRepoMapSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f46_${crypto.randomUUID()}`;
    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: idemKey,
      status: "active",
      payload: {
        name: parsed.name,
        workspaceRoot: parsed.workspaceRoot,
        maxTokenBudget: parsed.maxTokenBudget,
        enableDynamicSymbolFallback: parsed.enableDynamicSymbolFallback,
        enableR24SearchHook: parsed.enableR24SearchHook,
        packSloMs: parsed.packSloMs,
      } satisfies RepoMapPayload,
      nowMs: this.nowMs(),
    });
    this.breaker.recordSuccess(tenantId);
    if (!deduplicated) {
      this.usage.record({
        tenantId,
        actorId,
        featureId: "R36-F46",
        operation: "create_repo_map",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }
    return {
      record: toFeatureRecord<RepoMapPayload>(row),
      replayed: deduplicated,
    };
  }

  getRepoMap(
    tenantId: string,
    id: string,
  ): FeatureRecord<RepoMapPayload> | null {
    const row = this.repo.findById(tenantId, id);
    return row ? toFeatureRecord<RepoMapPayload>(row) : null;
  }

  listRepoMaps(tenantId: string): FeatureRecord<RepoMapPayload>[] {
    return this.repo
      .listByTenant(tenantId)
      .map((row) => toFeatureRecord<RepoMapPayload>(row));
  }

  updateRepoMap(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateRepoMapInput,
  ): FeatureRecord<RepoMapPayload> {
    const parsed = UpdateRepoMapSchema.parse(rawInput);
    const current = this.getRepoMap(tenantId, id);
    if (!current) {
      throw new RepoMapNotFoundError(id);
    }
    const t0 = performance.now();
    const updatedPayload: RepoMapPayload = {
      ...current.payload,
      name: parsed.name ?? current.payload.name,
      maxTokenBudget: parsed.maxTokenBudget ?? current.payload.maxTokenBudget,
      enableDynamicSymbolFallback:
        parsed.enableDynamicSymbolFallback ??
        current.payload.enableDynamicSymbolFallback,
    };
    const updatedRow = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status,
      payload: updatedPayload,
      nowMs: this.nowMs(),
    });
    if (!updatedRow) {
      throw new RepoMapNotFoundError(id);
    }
    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F46",
      operation: "update_repo_map",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });
    return toFeatureRecord<RepoMapPayload>(updatedRow);
  }

  softDeleteRepoMap(tenantId: string, actorId: string, id: string): void {
    const t0 = performance.now();
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });
    if (!deleted) {
      throw new RepoMapNotFoundError(id);
    }
    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F46",
      operation: "delete_repo_map",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });
  }

  packContext(
    tenantId: string,
    actorId: string,
    rawInput: PackContextInput,
    _idempotencyKey?: string,
  ): PackContextResult {
    const parsed = PackContextSchema.parse(rawInput);
    const repoMap = this.getRepoMap(tenantId, parsed.repoMapId);
    if (!repoMap) {
      throw new RepoMapNotFoundError(parsed.repoMapId);
    }

    const budget = parsed.tokenBudget ?? repoMap.payload.maxTokenBudget;
    const t0 = performance.now();
    const plan = buildRankedContextPack({
      query: parsed.query,
      files: parsed.files,
      tokenBudget: budget,
      enableDynamicSymbolFallback: repoMap.payload.enableDynamicSymbolFallback,
    });
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    const sloMet = latencyMs <= repoMap.payload.packSloMs;
    this.breaker.recordSuccess(tenantId);

    const pack = this.packs.append({
      tenantId,
      repoMapId: repoMap.id,
      queryText: parsed.query,
      totalFiles: plan.totalFiles,
      selectedFiles: plan.selectedFiles,
      tokenBudget: plan.tokenBudget,
      usedTokens: plan.usedTokens,
      fallbackUsed: plan.fallbackUsed,
      latencyMs,
      packSha256: plan.packSha256,
      nowMs: this.nowMs(),
    });

    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F46",
      operation: "pack_context",
      units: plan.selectedFiles,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return {
      pack,
      plan,
      latencyMs,
      sloMet,
      replayed: false,
    };
  }

  listPacks(tenantId: string, repoMapId: string): ContextPackRow[] {
    return this.packs.listByRepoMap(tenantId, repoMapId);
  }
}
