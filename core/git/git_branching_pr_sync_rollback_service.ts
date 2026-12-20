import {
  type DrizzleFeatureStateRepository,
  type DrizzleUsageLedgerRepository,
  type FeatureStateRow,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  sha256Checksum,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  decodeOpaqueCursor,
  DefaultGitBranchPrSyncAdapter,
  encodeOpaqueCursor,
  type GitBranchPrSyncAdapter,
} from "./git_branching_pr_sync_rollback_adapter";
import type {
  GitBranchPrSyncCreateInput,
  GitBranchPrSyncPatchInput,
  GitRollbackRequestInput,
} from "./git_branching_pr_sync_rollback_schema";

export const F06_EVENT_TYPE =
  "com.atelier.r36.git_branching_pr_sync_rollback.v1";

export class GitBranchingPrSyncRollbackService {
  private readonly adapter: GitBranchPrSyncAdapter;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    adapter?: GitBranchPrSyncAdapter,
    breaker?: TenantCircuitBreaker,
  ) {
    this.adapter = adapter ?? new DefaultGitBranchPrSyncAdapter();
    this.breaker = breaker ?? new TenantCircuitBreaker();
  }

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: GitBranchPrSyncCreateInput;
  }): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
    degraded: boolean;
    latencyMs: number;
  } {
    const start = Date.now();
    let degraded = false;
    let status =
      params.input.operation === "rollback" ? "rolled_back" : "synced";
    let plan: Record<string, unknown>;

    if (this.breaker.isOpen(params.tenantId)) {
      degraded = true;
      status = "degraded_fallback";
      plan = {
        operation: params.input.operation,
        baseBranch: params.input.baseBranch,
        headBranch: params.input.headBranch,
        targetCommitSha: params.input.targetCommitSha,
        rankedCommits: [],
        nextCursor: null,
        hasMore: false,
        deterministicFallback: true,
        reason: "CIRCUIT_BREAKER_OPEN",
        planDigest: sha256Checksum({
          fallback: true,
          sha: params.input.targetCommitSha,
        }),
      };
    } else {
      try {
        const res = this.adapter.planAndExecute(params.input);
        this.breaker.recordSuccess(params.tenantId);
        plan = { ...res };
      } catch {
        this.breaker.recordFailure(params.tenantId);
        degraded = true;
        status = "degraded_fallback";
        plan = {
          operation: params.input.operation,
          baseBranch: params.input.baseBranch,
          headBranch: params.input.headBranch,
          targetCommitSha: params.input.targetCommitSha,
          rankedCommits: [],
          nextCursor: null,
          hasMore: false,
          deterministicFallback: true,
          reason: "OWN13_GIT_SYNC_POOL_UNAVAILABLE",
          planDigest: sha256Checksum({
            fallback: true,
            sha: params.input.targetCommitSha,
          }),
        };
      }
    }

    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload: {
        repoSlug: params.input.repoSlug,
        plan,
        rollbackHistory: [],
      },
    });

    const latencyMs = Math.max(1, Date.now() - start);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: "R36-F06",
      operation: deduplicated ? "create_deduplicated" : "create",
      units: params.input.candidates.length,
      latencyMs,
      statusCode: deduplicated ? 200 : 201,
    });

    const event = buildCloudEvent({
      type: F06_EVENT_TYPE,
      source: "/api/v2/website_builder/git-branching-pr-sync-rollback",
      subject: row.id,
      data: {
        id: row.id,
        tenantId: row.tenantId,
        status: row.status,
        version: row.version,
        auditChecksum: row.auditChecksum,
        degraded,
      },
    });

    return { row, deduplicated, event, degraded, latencyMs };
  }

  list(tenantId: string): FeatureStateRow[] {
    return this.repo.listByTenant(tenantId);
  }

  listWithCursor(params: {
    tenantId: string;
    cursor?: string;
    limit?: number;
    statusFilter?: string;
  }): {
    items: FeatureStateRow[];
    nextCursor: string | null;
    hasMore: boolean;
  } {
    const all = this.repo
      .listByTenant(params.tenantId, 500)
      .filter((r) => !params.statusFilter || r.status === params.statusFilter);
    const offset = decodeOpaqueCursor(params.cursor);
    const limit = Math.min(100, Math.max(1, params.limit ?? 25));
    const items = all.slice(offset, offset + limit);
    const hasMore = offset + limit < all.length;
    return {
      items,
      nextCursor: hasMore ? encodeOpaqueCursor(offset + limit) : null,
      hasMore,
    };
  }

  getById(tenantId: string, id: string): FeatureStateRow | null {
    return this.repo.findById(tenantId, id);
  }

  findOwnerTenantById(id: string): string | null {
    return this.repo.findOwnerTenantById(id);
  }

  update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: GitBranchPrSyncPatchInput;
  }): FeatureStateRow | null {
    const start = Date.now();
    const existing = this.repo.findById(params.tenantId, params.id);
    if (!existing) return null;
    const prev = JSON.parse(existing.payloadJson) as Record<string, unknown>;
    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: params.input.expectedVersion,
      status: params.input.status,
      payload: {
        ...prev,
        ...(params.input.targetCommitSha
          ? { targetCommitSha: params.input.targetCommitSha }
          : {}),
      },
    });
    if (updated) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: "R36-F06",
        operation: "update",
        units: 1,
        latencyMs: Math.max(1, Date.now() - start),
        statusCode: 200,
      });
    }
    return updated;
  }

  rollback(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: GitRollbackRequestInput;
  }): { row: FeatureStateRow; event: CloudEventEnvelope } | null {
    const start = Date.now();
    const existing = this.repo.findById(params.tenantId, params.id);
    if (!existing) return null;

    const prev = JSON.parse(existing.payloadJson) as {
      repoSlug?: string;
      plan?: Record<string, unknown>;
      rollbackHistory?: Array<Record<string, unknown>>;
    };

    const previousSha = String(prev.plan?.targetCommitSha ?? "unknown");
    const historyEntry = {
      fromSha: previousSha,
      toSha: params.input.rollbackToSha,
      reason: params.input.reason,
      actorId: params.actorId,
      rolledBackAtMs: Date.now(),
      digest: sha256Checksum({
        id: params.id,
        fromSha: previousSha,
        toSha: params.input.rollbackToSha,
      }),
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: params.input.expectedVersion,
      status: "rolled_back",
      payload: {
        ...prev,
        plan: {
          ...prev.plan,
          targetCommitSha: params.input.rollbackToSha,
        },
        rollbackHistory: [...(prev.rollbackHistory ?? []), historyEntry],
      },
    });

    if (!updated) return null;

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: "R36-F06",
      operation: "rollback",
      units: 1,
      latencyMs: Math.max(1, Date.now() - start),
      statusCode: 200,
    });

    const event = buildCloudEvent({
      type: F06_EVENT_TYPE,
      source: "/api/v2/website_builder/git-branching-pr-sync-rollback",
      subject: updated.id,
      data: {
        id: updated.id,
        tenantId: updated.tenantId,
        status: updated.status,
        version: updated.version,
        rollback: historyEntry,
      },
    });

    return { row: updated, event };
  }

  softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
  }): boolean {
    const start = Date.now();
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    if (deleted) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: "R36-F06",
        operation: "delete",
        units: 1,
        latencyMs: Math.max(1, Date.now() - start),
        statusCode: 200,
      });
    }
    return deleted;
  }

  streamSse(tenantId: string, id: string): string | null {
    const row = this.repo.findById(tenantId, id);
    if (!row) return null;
    return formatSseStream([
      {
        id: `${row.id}:1`,
        event: "git_plan_verified",
        data: {
          id: row.id,
          status: row.status,
          version: row.version,
          auditChecksum: row.auditChecksum,
        },
      },
      {
        id: `${row.id}:2`,
        event: "complete",
        data: { id: row.id, done: true },
      },
    ]);
  }
}
