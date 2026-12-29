import { websiteBuilderWebstudioIslandBridgeF54 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleIslandSyncRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  toFeatureRecord,
  type FeatureRecord,
  type FeatureStateTable,
  type IslandSyncRow,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  syncWebstudioIsland,
  type WebstudioIslandManifest,
} from "./webstudio_island_bridge_adapter";
import {
  CreateBridgeSchema,
  SyncIslandSchema,
  UpdateBridgeSchema,
  type BridgePayload,
  type CreateBridgeInput,
  type SyncIslandInput,
  type UpdateBridgeInput,
} from "./webstudio_island_bridge_schema";

const FEATURE_ID = "R36-F54";

export { OptimisticLockError };

export class BridgeNotFoundError extends Error {
  readonly statusCode = 404;

  constructor(bridgeId: string) {
    super(`Webstudio island bridge not found: ${bridgeId}`);
    this.name = "BridgeNotFoundError";
  }
}

export interface WebstudioIslandBridgeServiceOptions {
  now?: () => number;
  circuitBreaker?: TenantCircuitBreaker;
}

export interface CreateBridgeResult {
  bridge: FeatureRecord<BridgePayload>;
  deduplicated: boolean;
}

export interface SyncIslandResult {
  sync: IslandSyncRow;
  esmManifest: WebstudioIslandManifest;
  scopedCss: string;
  propParityPct: number;
  mismatchedProps: string[];
  manifestSha256: string;
}

export class WebstudioIslandBridgeService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly syncRepo: DrizzleIslandSyncRepository;
  private readonly usage: DrizzleUsageLedgerRepository;
  private readonly now: () => number;
  private readonly breaker: TenantCircuitBreaker;

  constructor(db: ProdDb, options: WebstudioIslandBridgeServiceOptions = {}) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderWebstudioIslandBridgeF54 as unknown as FeatureStateTable,
    );
    this.syncRepo = new DrizzleIslandSyncRepository(db);
    this.usage = new DrizzleUsageLedgerRepository(db);
    this.now = options.now ?? (() => Date.now());
    this.breaker =
      options.circuitBreaker ??
      new TenantCircuitBreaker(5, 30_000, 30_000, this.now);
  }

  async createBridge(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: CreateBridgeInput;
  }): Promise<CreateBridgeResult> {
    const startMs = this.now();
    const parsed = CreateBridgeSchema.parse(params.input);

    const payload: BridgePayload = {
      name: parsed.name,
      cssLayerName: parsed.cssLayerName,
      enforceScopedCssLayer: parsed.enforceScopedCssLayer,
    };

    const { row, deduplicated } = await this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status: "active",
      payload,
      nowMs: startMs,
    });

    await this.usage.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: FEATURE_ID,
      operation: "create_bridge",
      units: deduplicated ? 0 : 1,
      latencyMs: Math.max(0, this.now() - startMs),
      statusCode: deduplicated ? 200 : 201,
      nowMs: this.now(),
    });

    this.breaker.recordSuccess(params.tenantId);

    return {
      bridge: toFeatureRecord<BridgePayload>(row),
      deduplicated,
    };
  }

  async getBridge(params: {
    tenantId: string;
    bridgeId: string;
  }): Promise<FeatureRecord<BridgePayload>> {
    const row = await this.repo.findById(params.tenantId, params.bridgeId);
    if (!row) {
      throw new BridgeNotFoundError(params.bridgeId);
    }
    return toFeatureRecord<BridgePayload>(row);
  }

  async listBridges(params: {
    tenantId: string;
  }): Promise<FeatureRecord<BridgePayload>[]> {
    const rows = await this.repo.listByTenant(params.tenantId);
    return rows.map((row) => toFeatureRecord<BridgePayload>(row));
  }

  async updateBridge(params: {
    tenantId: string;
    actorId: string;
    bridgeId: string;
    input: UpdateBridgeInput;
  }): Promise<FeatureRecord<BridgePayload>> {
    const startMs = this.now();
    const parsed = UpdateBridgeSchema.parse(params.input);

    const existing = await this.repo.findById(params.tenantId, params.bridgeId);
    if (!existing) {
      throw new BridgeNotFoundError(params.bridgeId);
    }

    const existingRecord = toFeatureRecord<BridgePayload>(existing);
    const nextPayload: BridgePayload = {
      name: parsed.name ?? existingRecord.payload.name,
      cssLayerName: parsed.cssLayerName ?? existingRecord.payload.cssLayerName,
      enforceScopedCssLayer:
        parsed.enforceScopedCssLayer ??
        existingRecord.payload.enforceScopedCssLayer,
    };

    const updated = await this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.bridgeId,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existingRecord.status,
      payload: nextPayload,
      nowMs: this.now(),
    });

    if (!updated) {
      throw new BridgeNotFoundError(params.bridgeId);
    }

    await this.usage.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: FEATURE_ID,
      operation: "update_bridge",
      units: 1,
      latencyMs: Math.max(0, this.now() - startMs),
      statusCode: 200,
      nowMs: this.now(),
    });

    this.breaker.recordSuccess(params.tenantId);

    return toFeatureRecord<BridgePayload>(updated);
  }

  async softDeleteBridge(params: {
    tenantId: string;
    actorId: string;
    bridgeId: string;
  }): Promise<boolean> {
    const startMs = this.now();
    const deleted = await this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.bridgeId,
      nowMs: startMs,
    });

    if (!deleted) {
      throw new BridgeNotFoundError(params.bridgeId);
    }

    await this.usage.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: FEATURE_ID,
      operation: "delete_bridge",
      units: 1,
      latencyMs: Math.max(0, this.now() - startMs),
      statusCode: 200,
      nowMs: this.now(),
    });

    this.breaker.recordSuccess(params.tenantId);

    return true;
  }

  async syncIsland(params: {
    tenantId: string;
    actorId: string;
    input: SyncIslandInput;
  }): Promise<SyncIslandResult> {
    const startMs = this.now();
    const parsed = SyncIslandSchema.parse(params.input);

    const bridge = await this.getBridge({
      tenantId: params.tenantId,
      bridgeId: parsed.bridgeId,
    });

    const adapterResult = syncWebstudioIsland({
      bridgeId: bridge.id,
      componentName: parsed.componentName,
      direction: parsed.direction,
      cssLayerName: bridge.payload.cssLayerName,
      enforceScopedCssLayer: bridge.payload.enforceScopedCssLayer,
      sourceProps: parsed.sourceProps,
      targetProps: parsed.targetProps,
      rawCss: parsed.rawCss,
    });

    const sync = await this.syncRepo.append({
      tenantId: params.tenantId,
      bridgeId: bridge.id,
      componentName: parsed.componentName,
      direction: parsed.direction,
      propParityPct: adapterResult.propParityPct,
      scopedLayerApplied: adapterResult.scopedLayerApplied,
      manifestSha256: adapterResult.manifestSha256,
      nowMs: this.now(),
    });

    await this.usage.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: FEATURE_ID,
      operation: "sync_island",
      units: 1,
      latencyMs: Math.max(0, this.now() - startMs),
      statusCode: 200,
      nowMs: this.now(),
    });

    this.breaker.recordSuccess(params.tenantId);

    return {
      sync,
      esmManifest: adapterResult.esmManifest,
      scopedCss: adapterResult.scopedCss,
      propParityPct: adapterResult.propParityPct,
      mismatchedProps: adapterResult.mismatchedProps,
      manifestSha256: adapterResult.manifestSha256,
    };
  }

  async listSyncs(params: {
    tenantId: string;
    bridgeId: string;
    limit?: number;
  }): Promise<IslandSyncRow[]> {
    await this.getBridge({
      tenantId: params.tenantId,
      bridgeId: params.bridgeId,
    });

    return this.syncRepo.listByBridge(
      params.tenantId,
      params.bridgeId,
      params.limit ?? 200,
    );
  }
}
