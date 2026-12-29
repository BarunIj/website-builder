import { randomBytes } from "node:crypto";
import * as prodSchema from "../../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzlePlatformEventRepository,
  type FeatureStateRow as DbFeatureStateRow,
  OptimisticLockError,
  type PlatformEventRow as DbPlatformEventRow,
  type ProdDb as DrizzleProdDb,
} from "../../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  computeEventSha256,
  executeWithStandaloneFallback,
  OWNXX_PROVIDER_UNAVAILABLE,
  signContextToken,
  TenantCircuitBreaker,
} from "./final_platform_integration_adapter";
import {
  DispatchPlatformEventSchema,
  F40_CLOUD_EVENT_TYPE,
  F40_CONTRACT,
  F40_FEATURE_ID,
  PlatformBindingCreateSchema,
  PlatformBindingPatchSchema,
  type PlatformBindingStatus,
  type TargetRepo,
} from "./final_platform_integration_schema";

export interface FeatureStateRow<TPayload = Record<string, unknown>> {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  status: PlatformBindingStatus;
  version: number;
  payload: TPayload;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PlatformEventRecord {
  id: string;
  tenantId: string;
  bindingId: string;
  targetRepo: TargetRepo;
  eventType: string;
  hopMs: number;
  degraded: boolean;
  eventSha256: string;
  createdAt: string;
}

export interface DrizzleFeatureStateRepositoryLike {
  create(input: {
    tenantId: string;
    idempotencyKey: string;
    status: PlatformBindingStatus;
    payload: Record<string, unknown>;
  }): Promise<{ row: FeatureStateRow; deduplicated: boolean }>;
  listByTenant(tenantId: string, limit?: number): Promise<FeatureStateRow[]>;
  findById(tenantId: string, id: string): Promise<FeatureStateRow | null>;
  updateWithOptimisticLock(input: {
    tenantId: string;
    id: string;
    expectedVersion: number;
    status?: PlatformBindingStatus;
    payload?: Record<string, unknown>;
  }): Promise<FeatureStateRow | null>;
  softDelete(input: {
    tenantId: string;
    id: string;
  }): Promise<FeatureStateRow | null>;
}

export interface DrizzlePlatformEventRepositoryLike {
  append(input: {
    tenantId: string;
    bindingId: string;
    targetRepo: TargetRepo;
    eventType: string;
    hopMs: number;
    degraded: boolean;
    eventSha256: string;
    nowMs?: number;
  }): Promise<PlatformEventRecord>;
  listByBinding(
    tenantId: string,
    bindingId: string,
    limit?: number,
  ): Promise<PlatformEventRecord[]>;
}

/**
 * Structural database contract supporting injection of the repository's Drizzle `ProdDb`
 * or an adapter-backed database handle exposing `bindings` and `events` repositories.
 */
export type ProdDb =
  | DrizzleProdDb
  | {
      websiteBuilderPlatformIntegrationBindingsF40?: DrizzleFeatureStateRepositoryLike;
      platformEvents?: DrizzlePlatformEventRepositoryLike;
      [key: string]: unknown;
    };

function mapDbFeatureRow(row: DbFeatureStateRow): FeatureStateRow {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payloadJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return {
    id: row.id,
    tenantId: row.tenantId,
    idempotencyKey: row.idempotencyKey,
    status: row.status as PlatformBindingStatus,
    version: row.version,
    payload,
    deletedAt:
      row.deletedAt === null ? null : new Date(row.deletedAt).toISOString(),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

function mapDbEventRow(row: DbPlatformEventRow): PlatformEventRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    bindingId: row.bindingId,
    targetRepo: row.targetRepo as TargetRepo,
    eventType: row.eventType,
    hopMs: row.hopMs,
    degraded: row.degraded !== 0,
    eventSha256: row.eventSha256,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

function wrapDrizzleBindingRepo(
  db: DrizzleProdDb,
): DrizzleFeatureStateRepositoryLike {
  const repo = new DrizzleFeatureStateRepository(
    db,
    prodSchema.websiteBuilderPlatformIntegrationBindingsF40,
  );
  return {
    async create(input) {
      const res = repo.create(input);
      return { row: mapDbFeatureRow(res.row), deduplicated: res.deduplicated };
    },
    async listByTenant(tenantId, limit) {
      return repo.listByTenant(tenantId, limit).map(mapDbFeatureRow);
    },
    async findById(tenantId, id) {
      const row = repo.findById(tenantId, id);
      return row ? mapDbFeatureRow(row) : null;
    },
    async updateWithOptimisticLock(input) {
      try {
        const updated = repo.updateWithOptimisticLock(input);
        return updated ? mapDbFeatureRow(updated) : null;
      } catch (err) {
        if (err instanceof OptimisticLockError) {
          return null;
        }
        throw err;
      }
    },
    async softDelete(input) {
      const existing = repo.findById(input.tenantId, input.id);
      if (!existing) return null;
      const nowMs = Date.now();
      const deleted = repo.softDelete({ ...input, nowMs });
      if (!deleted) return null;
      const mapped = mapDbFeatureRow(existing);
      return {
        ...mapped,
        status: "archived",
        deletedAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      };
    },
  };
}

function wrapDrizzleEventRepo(
  db: DrizzleProdDb,
): DrizzlePlatformEventRepositoryLike {
  const repo = new DrizzlePlatformEventRepository(db);
  return {
    async append(input) {
      return mapDbEventRow(repo.append(input));
    },
    async listByBinding(tenantId, bindingId, limit) {
      return repo.listByBinding(tenantId, bindingId, limit).map(mapDbEventRow);
    },
  };
}

export class BindingNotFoundError extends Error {
  constructor(tenantId: string, bindingId: string) {
    super(`Platform binding '${bindingId}' not found for tenant '${tenantId}'`);
    this.name = "BindingNotFoundError";
  }
}

export class OptimisticLockConflictError extends Error {
  constructor(bindingId: string, expectedVersion: number) {
    super(
      `Optimistic lock conflict for binding '${bindingId}' at expectedVersion=${expectedVersion}`,
    );
    this.name = "OptimisticLockConflictError";
  }
}

export interface CreateBindingResult {
  row: FeatureStateRow;
  deduplicated: boolean;
  event: CloudEventEnvelope;
}

export interface DispatchEventResult {
  eventRecord: PlatformEventRecord;
  cloudEvent: CloudEventEnvelope;
  hopMs: number;
  degraded: boolean;
  standaloneFallbackUsed: boolean;
  withinSla: boolean;
  errorCode?: typeof OWNXX_PROVIDER_UNAVAILABLE;
}

const DEFAULT_SOURCE = "urn:atelier:r36:final-platform-integration:p5";

export class FinalPlatformIntegrationService {
  private readonly bindingRepo: DrizzleFeatureStateRepositoryLike;
  private readonly eventRepo: DrizzlePlatformEventRepositoryLike;
  private readonly signingSecret: string;
  private readonly circuitBreaker: TenantCircuitBreaker;

  constructor(params: {
    db: ProdDb;
    signingSecret?: string;
    circuitBreaker?: TenantCircuitBreaker;
  }) {
    const maybeMock = params.db as {
      websiteBuilderPlatformIntegrationBindingsF40?: DrizzleFeatureStateRepositoryLike;
      platformEvents?: DrizzlePlatformEventRepositoryLike;
    };
    this.bindingRepo =
      maybeMock.websiteBuilderPlatformIntegrationBindingsF40 ??
      wrapDrizzleBindingRepo(params.db as DrizzleProdDb);
    this.eventRepo =
      maybeMock.platformEvents ??
      wrapDrizzleEventRepo(params.db as DrizzleProdDb);
    this.signingSecret =
      params.signingSecret ?? randomBytes(32).toString("base64url");
    this.circuitBreaker =
      params.circuitBreaker ?? new TenantCircuitBreaker(5, 30_000, 30_000);
  }

  async createBinding(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: unknown,
  ): Promise<CreateBindingResult> {
    const input = PlatformBindingCreateSchema.parse(rawInput ?? {});
    const contextToken = signContextToken(
      {
        sub: actorId,
        tenantId,
        platformId: input.platformId,
        scopes: ["platform:binding:write", "platform:event:dispatch"],
        ...(input.zedToken ? { zedToken: input.zedToken } : {}),
      },
      this.signingSecret,
    );

    const payload: Record<string, unknown> = {
      featureId: F40_FEATURE_ID,
      contract: F40_CONTRACT,
      platformId: input.platformId,
      participatingRepos: input.participatingRepos,
      standaloneGuarantee: input.standaloneGuarantee,
      ...(input.zedToken ? { zedToken: input.zedToken } : {}),
      actorId,
      contextToken,
    };

    const { row, deduplicated } = await this.bindingRepo.create({
      tenantId,
      idempotencyKey,
      status: "active",
      payload,
    });

    const event = buildCloudEvent({
      type: F40_CLOUD_EVENT_TYPE,
      source: DEFAULT_SOURCE,
      subject: `binding/${row.id}`,
      data: {
        featureId: F40_FEATURE_ID,
        contract: F40_CONTRACT,
        action: deduplicated ? "binding.deduplicated" : "binding.created",
        bindingId: row.id,
        platformId: input.platformId,
        participatingRepos: input.participatingRepos,
        standaloneGuarantee: input.standaloneGuarantee,
        actorId,
        version: row.version,
        status: row.status,
      },
    });

    return { row, deduplicated, event };
  }

  async listBindings(
    tenantId: string,
    limit?: number,
  ): Promise<FeatureStateRow[]> {
    return this.bindingRepo.listByTenant(tenantId, limit);
  }

  async getBinding(tenantId: string, id: string): Promise<FeatureStateRow> {
    const row = await this.bindingRepo.findById(tenantId, id);
    if (!row || row.deletedAt !== null) {
      throw new BindingNotFoundError(tenantId, id);
    }
    return row;
  }

  async updateBinding(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): Promise<FeatureStateRow> {
    const input = PlatformBindingPatchSchema.parse(rawInput);
    const existing = await this.bindingRepo.findById(tenantId, id);
    if (!existing || existing.deletedAt !== null) {
      throw new BindingNotFoundError(tenantId, id);
    }

    const updatedPayload: Record<string, unknown> = {
      ...existing.payload,
      ...(input.zedToken !== undefined ? { zedToken: input.zedToken } : {}),
      updatedBy: actorId,
    };

    const updated = await this.bindingRepo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status ?? existing.status,
      payload: updatedPayload,
    });

    if (!updated) {
      throw new OptimisticLockConflictError(id, input.expectedVersion);
    }
    return updated;
  }

  async softDeleteBinding(
    tenantId: string,
    _actorId: string,
    id: string,
  ): Promise<FeatureStateRow> {
    const existing = await this.bindingRepo.findById(tenantId, id);
    if (!existing || existing.deletedAt !== null) {
      throw new BindingNotFoundError(tenantId, id);
    }

    const deleted = await this.bindingRepo.softDelete({ tenantId, id });
    if (!deleted) {
      throw new BindingNotFoundError(tenantId, id);
    }
    return deleted;
  }

  async dispatchEvent(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
  ): Promise<DispatchEventResult> {
    const input = DispatchPlatformEventSchema.parse(rawInput);
    const binding = await this.getBinding(tenantId, input.bindingId);

    const platformId =
      typeof binding.payload.platformId === "string"
        ? binding.payload.platformId
        : "P5-atelier-creative-studio";

    const contextToken = signContextToken(
      {
        sub: actorId,
        tenantId,
        platformId,
        scopes: ["platform:event:dispatch"],
        ...(typeof binding.payload.zedToken === "string"
          ? { zedToken: binding.payload.zedToken }
          : {}),
      },
      this.signingSecret,
    );

    const circuitOpen = this.circuitBreaker.isOpen(tenantId);
    const outcome = await executeWithStandaloneFallback({
      targetRepo: input.targetRepo,
      eventType: input.eventType,
      simulatePeerOutage: input.simulatePeerOutage,
      circuitOpen,
    });

    if (outcome.degraded) {
      this.circuitBreaker.recordFailure(tenantId);
    } else {
      this.circuitBreaker.recordSuccess(tenantId);
    }

    const cloudEvent = buildCloudEvent({
      type: F40_CLOUD_EVENT_TYPE,
      source: DEFAULT_SOURCE,
      subject: `binding/${binding.id}/repo/${input.targetRepo}`,
      data: {
        featureId: F40_FEATURE_ID,
        contract: F40_CONTRACT,
        bindingId: binding.id,
        targetRepo: input.targetRepo,
        eventType: input.eventType,
        actorId,
        contextToken,
        degraded: outcome.degraded,
        standaloneFallbackUsed: outcome.standaloneFallbackUsed,
        ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
        payload: input.payload,
        delivery: outcome.result,
      },
    });

    const eventSha256 = computeEventSha256(cloudEvent);
    const eventRecord = await this.eventRepo.append({
      tenantId,
      bindingId: binding.id,
      targetRepo: input.targetRepo,
      eventType: input.eventType,
      hopMs: outcome.hopMs,
      degraded: outcome.degraded,
      eventSha256,
    });

    return {
      eventRecord,
      cloudEvent,
      hopMs: outcome.hopMs,
      degraded: outcome.degraded,
      standaloneFallbackUsed: outcome.standaloneFallbackUsed,
      withinSla: outcome.withinSla,
      ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
    };
  }

  async listEvents(
    tenantId: string,
    bindingId: string,
    limit?: number,
  ): Promise<PlatformEventRecord[]> {
    // Verify binding belongs to tenant before reading its event ledger.
    await this.getBinding(tenantId, bindingId);
    return this.eventRepo.listByBinding(tenantId, bindingId, limit);
  }
}
