import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderGithubPrSyncF66 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzlePrSyncRunRepository,
  DrizzleUsageLedgerRepository,
  type FeatureRecord,
  type FeatureStateTable,
  OptimisticLockError,
  type ProdDb,
  type PrSyncRunRow,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  type CreateGithubPrSyncInput,
  CreateGithubPrSyncSchema,
  type GithubPrSyncPayload,
  type SyncPrInput,
  SyncPrSchema,
  type UpdateGithubPrSyncInput,
  UpdateGithubPrSyncSchema,
} from "./github_pr_sync_contracts";

export { OptimisticLockError };

export class GithubPrSyncNotFoundError extends Error {
  readonly code = "GITHUB_PR_SYNC_NOT_FOUND";
  constructor(id: string) {
    super(`GitHub PR sync config '${id}' was not found for this tenant.`);
    this.name = "GithubPrSyncNotFoundError";
  }
}

export class BranchProtectionError extends Error {
  readonly code = "BRANCH_PROTECTION_VIOLATION";
  constructor(branchName: string) {
    super(
      `Direct push to protected branch '${branchName}' is blocked. Use a feature branch.`,
    );
    this.name = "BranchProtectionError";
  }
}

export interface SyncPrResult {
  run: PrSyncRunRow;
  branchName: string;
  rebaseMode: "three_way_ast_rebase" | "fast_forward";
  cleanDiff: boolean;
  semanticSummary: string;
  degradedFallback: boolean;
  latencyMs: number;
}

export class GithubPrSyncService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly runs: DrizzlePrSyncRunRepository;
  private readonly usage: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderGithubPrSyncF66 as unknown as FeatureStateTable,
    );
    this.runs = new DrizzlePrSyncRunRepository(db);
    this.usage = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createSync(
    tenantId: string,
    actorId: string,
    rawInput: CreateGithubPrSyncInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<GithubPrSyncPayload>; replayed: boolean } {
    const parsed = CreateGithubPrSyncSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f66_${crypto.randomUUID()}`;
    const payload: GithubPrSyncPayload = {
      name: parsed.name,
      repoOwner: parsed.repoOwner,
      repoName: parsed.repoName,
      baseBranch: parsed.baseBranch,
      protectMainBranch: parsed.protectMainBranch,
      maxFilesPerPr: parsed.maxFilesPerPr,
    };
    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: idemKey,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });
    if (!deduplicated) {
      this.usage.record({
        tenantId,
        actorId,
        featureId: "R36-F66",
        operation: "create_github_pr_sync",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }
    return {
      record: toFeatureRecord<GithubPrSyncPayload>(row),
      replayed: deduplicated,
    };
  }

  getSync(
    tenantId: string,
    id: string,
  ): FeatureRecord<GithubPrSyncPayload> | null {
    const row = this.repo.findById(tenantId, id);
    return row ? toFeatureRecord<GithubPrSyncPayload>(row) : null;
  }

  listSyncs(
    tenantId: string,
    limit = 50,
  ): Array<FeatureRecord<GithubPrSyncPayload>> {
    return this.repo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<GithubPrSyncPayload>(row));
  }

  updateSync(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateGithubPrSyncInput,
  ): FeatureRecord<GithubPrSyncPayload> {
    const parsed = UpdateGithubPrSyncSchema.parse(rawInput);
    const existing = this.getSync(tenantId, id);
    if (!existing) throw new GithubPrSyncNotFoundError(id);
    const t0 = performance.now();
    const nextPayload: GithubPrSyncPayload = {
      name: parsed.name ?? existing.payload.name,
      repoOwner: existing.payload.repoOwner,
      repoName: existing.payload.repoName,
      baseBranch: parsed.baseBranch ?? existing.payload.baseBranch,
      protectMainBranch:
        parsed.protectMainBranch ?? existing.payload.protectMainBranch,
      maxFilesPerPr: parsed.maxFilesPerPr ?? existing.payload.maxFilesPerPr,
    };
    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: nextPayload,
      nowMs: this.nowMs(),
    });
    if (!updated) throw new GithubPrSyncNotFoundError(id);
    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F66",
      operation: "update_github_pr_sync",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });
    return toFeatureRecord<GithubPrSyncPayload>(updated);
  }

  deleteSync(tenantId: string, actorId: string, id: string): boolean {
    const t0 = performance.now();
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });
    if (deleted) {
      this.usage.record({
        tenantId,
        actorId,
        featureId: "R36-F66",
        operation: "delete_github_pr_sync",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 200,
        nowMs: this.nowMs(),
      });
    }
    return deleted;
  }

  listRuns(tenantId: string, syncId: string): PrSyncRunRow[] {
    return this.runs.listBySync(tenantId, syncId);
  }

  syncPr(
    tenantId: string,
    actorId: string,
    syncId: string,
    rawInput: SyncPrInput,
  ): SyncPrResult {
    const input = SyncPrSchema.parse(rawInput);
    const config = this.getSync(tenantId, syncId);
    if (!config) throw new GithubPrSyncNotFoundError(syncId);

    if (
      config.payload.protectMainBranch &&
      input.branchName === config.payload.baseBranch
    ) {
      throw new BranchProtectionError(input.branchName);
    }

    const t0 = performance.now();
    let degradedFallback = false;
    if (input.simulateFailure || this.breaker.isOpen(tenantId)) {
      this.breaker.recordFailure(tenantId);
      degradedFallback = true;
    } else {
      this.breaker.recordSuccess(tenantId);
    }

    const rebaseMode: "three_way_ast_rebase" | "fast_forward" =
      input.hasMergeConflict ? "three_way_ast_rebase" : "fast_forward";
    const cleanDiff =
      input.changedFiles.length <= config.payload.maxFilesPerPr &&
      !degradedFallback;
    const semanticSummary = `${input.title} (${input.changedFiles.length} file(s), ${rebaseMode})`;
    const diffSha256 = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          tenantId,
          syncId,
          branchName: input.branchName,
          changedFiles: [...input.changedFiles].sort(),
          rebaseMode,
        }),
      )
      .digest("hex");

    const run = this.runs.record({
      tenantId,
      syncId,
      branchName: input.branchName,
      filesChanged: input.changedFiles.length,
      rebaseMode,
      cleanDiff,
      diffSha256,
      nowMs: this.nowMs(),
    });
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F66",
      operation: "sync_github_pr",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return {
      run,
      branchName: input.branchName,
      rebaseMode,
      cleanDiff,
      semanticSummary,
      degradedFallback,
      latencyMs,
    };
  }
}
