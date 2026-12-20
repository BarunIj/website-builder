import * as schema from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleReplicationEventRepository,
  type FeatureStateRow,
  type ProdDb,
  type ReplicationEventRow,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  computeReplicationPayloadDigest,
  estimateReplicationLagMs,
  type GeoRouteDecision,
  selectNearestHealthyRegion,
} from "./active_active_multi_region_geo_replication_adapter";
import {
  F36_CLOUD_EVENT_TYPE,
  F36_CONTRACT,
  F36_FEATURE_ID,
  RegionalShardCreateSchema,
  RegionalShardPatchSchema,
  ReplicateShardWriteSchema,
  type SupportedRegion,
} from "./active_active_multi_region_geo_replication_schema";

export class MultiRegionGeoReplicationService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly repEvents: DrizzleReplicationEventRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(params: { db: ProdDb; circuitBreaker?: TenantCircuitBreaker }) {
    this.repo = new DrizzleFeatureStateRepository(
      params.db,
      schema.websiteBuilderRegionalShardDirectoryF36,
    );
    this.repEvents = new DrizzleReplicationEventRepository(params.db);
    this.breaker =
      params.circuitBreaker ?? new TenantCircuitBreaker(5, 30_000, 30_000);
  }

  createShard(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: unknown,
  ): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope<unknown>;
  } {
    const parsed = RegionalShardCreateSchema.parse(rawInput);
    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey,
      status: "active",
      payload: { ...parsed, actorId },
    });
    this.breaker.recordSuccess(tenantId);

    const event = buildCloudEvent({
      type: F36_CLOUD_EVENT_TYPE,
      source: `urn:atelier:${F36_FEATURE_ID}:${tenantId}`,
      subject: row.id,
      data: {
        featureId: F36_FEATURE_ID,
        contract: F36_CONTRACT,
        shardId: row.id,
        homeRegion: parsed.homeRegion,
        replicaRegions: parsed.replicaRegions,
        deduplicated,
      },
    });
    return { row, deduplicated, event };
  }

  listShards(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.repo.listByTenant(tenantId, limit);
  }

  getShard(tenantId: string, id: string): FeatureStateRow | null {
    return this.repo.findById(tenantId, id);
  }

  updateShard(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): FeatureStateRow | null {
    const parsed = RegionalShardPatchSchema.parse(rawInput);
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return null;
    const prev = JSON.parse(existing.payloadJson) as Record<string, unknown>;
    const nextPayload = {
      ...prev,
      updatedBy: actorId,
      ...(parsed.homeRegion ? { homeRegion: parsed.homeRegion } : {}),
      ...(parsed.replicaRegions
        ? { replicaRegions: parsed.replicaRegions }
        : {}),
    };
    return this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: nextPayload,
    });
  }

  softDeleteShard(
    tenantId: string,
    actorId: string,
    id: string,
  ): { deleted: boolean; actorId: string } {
    return { deleted: this.repo.softDelete({ tenantId, id }), actorId };
  }

  replicateWrite(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
  ): {
    route: GeoRouteDecision;
    replicated: ReplicationEventRow[];
    maxLagMs: number;
    withinSla: boolean;
    event: CloudEventEnvelope<unknown>;
  } | null {
    const parsed = ReplicateShardWriteSchema.parse(rawInput);
    const shard = this.repo.findById(tenantId, parsed.shardId);
    if (!shard) return null;
    const cfg = JSON.parse(shard.payloadJson) as {
      homeRegion: SupportedRegion;
      replicaRegions: SupportedRegion[];
      targetTtfbMs?: number;
    };

    const allRegions: SupportedRegion[] = Array.from(
      new Set([cfg.homeRegion, ...cfg.replicaRegions]),
    );
    const route = selectNearestHealthyRegion({
      sourceRegion: parsed.sourceRegion,
      candidates: allRegions,
      unavailableRegion: parsed.simulateRegionOutage,
      targetTtfbMs: cfg.targetTtfbMs ?? 80,
    });

    const digest = computeReplicationPayloadDigest({
      actorId,
      payload: parsed.payload,
      shardId: parsed.shardId,
    });

    const replicated: ReplicationEventRow[] = [];
    let maxLagMs = 0;
    for (const target of allRegions) {
      const lagMs = estimateReplicationLagMs(route.selectedRegion, target);
      if (lagMs > maxLagMs) maxLagMs = lagMs;
      const status =
        target === parsed.simulateRegionOutage
          ? "deferred_outage"
          : "replicated";
      replicated.push(
        this.repEvents.append({
          tenantId,
          shardId: parsed.shardId,
          sourceRegion: route.selectedRegion,
          targetRegion: target,
          lagMs,
          status,
          payloadSha256: digest,
        }),
      );
    }

    const event = buildCloudEvent({
      type: F36_CLOUD_EVENT_TYPE,
      source: `urn:atelier:${F36_FEATURE_ID}:${tenantId}`,
      subject: parsed.shardId,
      data: {
        action: "geo_replicate_write",
        selectedRegion: route.selectedRegion,
        failoverUsed: route.failoverUsed,
        maxLagMs,
        withinSla: route.withinSla,
        digest,
      },
    });
    return { route, replicated, maxLagMs, withinSla: route.withinSla, event };
  }

  listReplicationEvents(
    tenantId: string,
    shardId: string,
    limit = 200,
  ): ReplicationEventRow[] {
    return this.repEvents.listByShard(tenantId, shardId, limit);
  }
}
