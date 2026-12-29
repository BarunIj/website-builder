import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderGitCheckpointTimetravelF47 } from "../../src/db/prod_schema";
import {
  DrizzleCheckpointSnapshotRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  toFeatureRecord,
  type CheckpointSnapshotRow,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  buildShadowRef,
  computeDeltaPackStats,
  computeTreeSha256,
} from "./git_checkpoint_timetravel_adapter";
import {
  CreateCheckpointSchema,
  CreateTimelineSchema,
  RestoreCheckpointSchema,
  UpdateTimelineSchema,
  type CreateCheckpointInput,
  type CreateCheckpointResult,
  type CreateTimelineInput,
  type CreateTimelineResult,
  type RestoreCheckpointInput,
  type RestoreCheckpointResult,
  type TimelinePayload,
  type UpdateTimelineInput,
} from "./git_checkpoint_timetravel_schema";

export { OptimisticLockError };

export class TimelineNotFoundError extends Error {
  readonly code = "TIMELINE_NOT_FOUND";
  constructor(id: string) {
    super(`Checkpoint timeline '${id}' was not found for this tenant.`);
    this.name = "TimelineNotFoundError";
  }
}

export class SnapshotNotFoundError extends Error {
  readonly code = "SNAPSHOT_NOT_FOUND";
  constructor(id: string) {
    super(`Checkpoint snapshot '${id}' was not found for this tenant.`);
    this.name = "SnapshotNotFoundError";
  }
}

export class GitCheckpointTimetravelService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly snapshotRepo: DrizzleCheckpointSnapshotRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;
  private readonly cpIdemCache = new Map<string, CreateCheckpointResult>();

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderGitCheckpointTimetravelF47 as unknown as FeatureStateTable,
    );
    this.snapshotRepo = new DrizzleCheckpointSnapshotRepository(db);
    this.usageRepo = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createTimeline(
    tenantId: string,
    actorId: string,
    rawInput: CreateTimelineInput,
    idempotencyKey?: string,
  ): CreateTimelineResult {
    const parsed = CreateTimelineSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f47_${crypto.randomUUID()}`;
    const payload: TimelinePayload = {
      name: parsed.name,
      repoRoot: parsed.repoRoot,
      shadowRefPrefix: parsed.shadowRefPrefix,
      compressionCodec: parsed.compressionCodec,
      maxSnapshots: parsed.maxSnapshots,
      restoreSloMs: parsed.restoreSloMs,
    };

    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: idemKey,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });
    this.breaker.recordSuccess(tenantId);

    if (!deduplicated) {
      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: "R36-F47",
        operation: "create_timeline",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }

    return {
      record: toFeatureRecord<TimelinePayload>(row),
      replayed: deduplicated,
    };
  }

  getTimeline(
    tenantId: string,
    id: string,
  ): FeatureRecord<TimelinePayload> | null {
    const row = this.repo.findById(tenantId, id);
    return row ? toFeatureRecord<TimelinePayload>(row) : null;
  }

  listTimelines(tenantId: string): FeatureRecord<TimelinePayload>[] {
    return this.repo
      .listByTenant(tenantId)
      .map((row) => toFeatureRecord<TimelinePayload>(row));
  }

  updateTimeline(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateTimelineInput,
  ): FeatureRecord<TimelinePayload> {
    const parsed = UpdateTimelineSchema.parse(rawInput);
    const current = this.getTimeline(tenantId, id);
    if (!current) {
      throw new TimelineNotFoundError(id);
    }

    const t0 = performance.now();
    const updatedPayload: TimelinePayload = {
      ...current.payload,
      name: parsed.name ?? current.payload.name,
      compressionCodec:
        parsed.compressionCodec ?? current.payload.compressionCodec,
      maxSnapshots: parsed.maxSnapshots ?? current.payload.maxSnapshots,
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status,
      payload: updatedPayload,
      nowMs: this.nowMs(),
    });
    if (!updated) {
      throw new TimelineNotFoundError(id);
    }

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F47",
      operation: "update_timeline",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return toFeatureRecord<TimelinePayload>(updated);
  }

  softDeleteTimeline(tenantId: string, actorId: string, id: string): void {
    const t0 = performance.now();
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });
    if (!deleted) {
      throw new TimelineNotFoundError(id);
    }
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F47",
      operation: "delete_timeline",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });
  }

  createCheckpoint(
    tenantId: string,
    actorId: string,
    rawInput: CreateCheckpointInput,
    idempotencyKey?: string,
  ): CreateCheckpointResult {
    const parsed = CreateCheckpointSchema.parse(rawInput);
    if (idempotencyKey) {
      const cached = this.cpIdemCache.get(`${tenantId}:${idempotencyKey}`);
      if (cached) {
        return { ...cached, replayed: true };
      }
    }
    const timeline = this.getTimeline(tenantId, parsed.timelineId);
    if (!timeline) {
      throw new TimelineNotFoundError(parsed.timelineId);
    }

    if (parsed.parentSnapshotId) {
      const parent = this.snapshotRepo.getById(
        tenantId,
        parsed.parentSnapshotId,
      );
      if (!parent || parent.timelineId !== timeline.id) {
        throw new SnapshotNotFoundError(parsed.parentSnapshotId);
      }
    }

    const t0 = performance.now();
    const existingList = this.snapshotRepo.listByTimeline(
      tenantId,
      timeline.id,
      5000,
    );
    const existingCount = existingList.length;
    const resolvedParentId =
      parsed.parentSnapshotId !== undefined
        ? parsed.parentSnapshotId
        : (existingList[0]?.id ?? null);
    const shadowRef = buildShadowRef(
      timeline.payload.shadowRefPrefix,
      timeline.id,
      existingCount + 1,
    );
    const treeSha256 = computeTreeSha256(parsed.files);
    const stats = computeDeltaPackStats(parsed.files);
    const deltaBytes =
      timeline.payload.compressionCodec === "zstd-delta"
        ? stats.deltaBytes
        : stats.rawBytes;

    const snapshot = this.snapshotRepo.append({
      tenantId,
      timelineId: timeline.id,
      parentSnapshotId: resolvedParentId,
      shadowRef,
      label: parsed.label,
      fileCount: stats.fileCount,
      rawBytes: stats.rawBytes,
      deltaBytes,
      treeSha256,
      restoreLatencyMs: 0,
      nowMs: this.nowMs(),
    });

    this.breaker.recordSuccess(tenantId);
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F47",
      operation: "create_checkpoint",
      units: stats.fileCount,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 201,
      nowMs: this.nowMs(),
    });

    const result: CreateCheckpointResult = {
      snapshot,
      compressionRatio: stats.compressionRatio,
      replayed: false,
    };
    if (idempotencyKey) {
      this.cpIdemCache.set(`${tenantId}:${idempotencyKey}`, result);
    }
    return result;
  }

  restoreCheckpoint(
    tenantId: string,
    actorId: string,
    rawInput: RestoreCheckpointInput,
  ): RestoreCheckpointResult {
    const parsed = RestoreCheckpointSchema.parse(rawInput);
    const timeline = this.getTimeline(tenantId, parsed.timelineId);
    if (!timeline) {
      throw new TimelineNotFoundError(parsed.timelineId);
    }

    const t0 = performance.now();
    const snapshot = this.snapshotRepo.getById(tenantId, parsed.snapshotId);
    if (!snapshot || snapshot.timelineId !== timeline.id) {
      throw new SnapshotNotFoundError(parsed.snapshotId);
    }

    const restoreLatencyMs = Math.max(1, Math.round(performance.now() - t0));
    const sloMet = restoreLatencyMs <= timeline.payload.restoreSloMs;
    this.breaker.recordSuccess(tenantId);

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F47",
      operation: "restore_checkpoint",
      units: 1,
      latencyMs: restoreLatencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return {
      timelineId: timeline.id,
      restoredSnapshotId: snapshot.id,
      shadowRef: snapshot.shadowRef,
      treeSha256: snapshot.treeSha256,
      restoreLatencyMs,
      sloMet,
    };
  }

  listCheckpoints(
    tenantId: string,
    timelineId: string,
  ): CheckpointSnapshotRow[] {
    return this.snapshotRepo.listByTimeline(tenantId, timelineId);
  }
}
