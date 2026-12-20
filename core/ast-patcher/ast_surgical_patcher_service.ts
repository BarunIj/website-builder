import { randomUUID } from "node:crypto";
import {
  DrizzleFeatureStateRepository,
  DrizzlePatchOperationRepository,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import * as schema from "../../src/db/prod_schema";
import {
  applySurgicalPatch,
  buildCloudEvent,
  CircuitBreakerOpenError,
  sha256Hex,
  TenantCircuitBreaker,
  type CloudEventV1,
  type SurgicalPatchResult,
} from "./ast_surgical_patcher_adapter";
import {
  ApplyPatchSchema,
  F45_FEATURE_ID,
  F45_ROUTE,
  PatcherCreateSchema,
  PatcherPatchSchema,
} from "./ast_surgical_patcher_schema";

export class PatcherNotFoundError extends Error {
  constructor(id: string) {
    super(`Patcher "${id}" not found`);
    this.name = "PatcherNotFoundError";
  }
}

export class OptimisticLockError extends Error {
  constructor(id: string, expectedVersion: number, actualVersion?: number) {
    super(
      `Optimistic lock conflict for patcher "${id}": expected version ${expectedVersion}${
        actualVersion !== undefined ? `, actual version ${actualVersion}` : ""
      }`,
    );
    this.name = "OptimisticLockError";
  }
}

export interface PatcherRecord {
  id: string;
  tenantId: string;
  version: number;
  status: string;
  name: string;
  language: string;
  fuzzyMatchEnabled: boolean;
  anchorSimilarityThreshold: number;
  description?: string;
  idempotencyKey?: string;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface PatchOperationRecord {
  id: string;
  tenantId: string;
  patcherId: string;
  filePath: string;
  matchTier: SurgicalPatchResult["matchTier"];
  applied: boolean;
  originalTokens: number;
  patchedTokens: number;
  reductionPct: number;
  diffSha256: string;
  unifiedDiff: string;
  createdBy: string;
  createdAt: string;
}

export interface ApplyPatchResponse extends SurgicalPatchResult {
  operation: PatchOperationRecord;
  event: CloudEventV1<{
    featureId: string;
    patcherId: string;
    operationId: string;
    filePath: string;
    matchTier: SurgicalPatchResult["matchTier"];
    applied: boolean;
    reductionPct: number;
    diffSha256: string;
  }>;
}

export interface AstSurgicalPatcherServiceOptions {
  db: ProdDb;
  circuitBreaker?: TenantCircuitBreaker;
}

function mapStateRowToPatcher(row: Record<string, unknown>): PatcherRecord {
  let payload: Record<string, unknown> = {};
  if (row.payload && typeof row.payload === "object") {
    payload = row.payload as Record<string, unknown>;
  } else if (typeof row.payloadJson === "string") {
    try {
      const parsedJson = JSON.parse(row.payloadJson) as unknown;
      if (parsedJson && typeof parsedJson === "object") {
        payload = parsedJson as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }
  }
  const data =
    row.data && typeof row.data === "object"
      ? (row.data as Record<string, unknown>)
      : payload;

  return {
    id: String(row.id ?? ""),
    tenantId: String(row.tenantId ?? row.tenant_id ?? ""),
    version: Number(row.version ?? 1),
    status: String(row.status ?? data.status ?? "active"),
    name: String(row.name ?? data.name ?? ""),
    language: String(row.language ?? data.language ?? "typescript"),
    fuzzyMatchEnabled: Boolean(
      row.fuzzyMatchEnabled ?? data.fuzzyMatchEnabled ?? true,
    ),
    anchorSimilarityThreshold: Number(
      row.anchorSimilarityThreshold ?? data.anchorSimilarityThreshold ?? 0.6,
    ),
    description:
      typeof (row.description ?? data.description) === "string"
        ? String(row.description ?? data.description)
        : undefined,
    idempotencyKey:
      typeof (
        row.idempotencyKey ??
        row.idempotency_key ??
        data.idempotencyKey
      ) === "string"
        ? String(
            row.idempotencyKey ?? row.idempotency_key ?? data.idempotencyKey,
          )
        : undefined,
    createdBy: String(row.createdBy ?? row.created_by ?? data.createdBy ?? ""),
    updatedBy: String(row.updatedBy ?? row.updated_by ?? data.updatedBy ?? ""),
    createdAt: String(
      row.createdAt ??
        row.created_at ??
        data.createdAt ??
        new Date().toISOString(),
    ),
    updatedAt: String(
      row.updatedAt ??
        row.updated_at ??
        data.updatedAt ??
        new Date().toISOString(),
    ),
    deletedAt:
      row.deletedAt !== undefined
        ? (row.deletedAt as string | null)
        : row.deleted_at !== undefined
          ? (row.deleted_at as string | null)
          : null,
  };
}

function mapOperationRow(row: Record<string, unknown>): PatchOperationRecord {
  const payload =
    row.payload && typeof row.payload === "object"
      ? (row.payload as Record<string, unknown>)
      : {};
  return {
    id: String(row.id ?? ""),
    tenantId: String(row.tenantId ?? row.tenant_id ?? ""),
    patcherId: String(
      row.patcherId ?? row.patcher_id ?? payload.patcherId ?? "",
    ),
    filePath: String(row.filePath ?? row.file_path ?? payload.filePath ?? ""),
    matchTier: String(
      row.matchTier ?? row.match_tier ?? payload.matchTier ?? "no-match",
    ) as SurgicalPatchResult["matchTier"],
    applied: Boolean(row.applied ?? payload.applied ?? false),
    originalTokens: Number(
      row.originalTokens ?? row.original_tokens ?? payload.originalTokens ?? 0,
    ),
    patchedTokens: Number(
      row.patchedTokens ?? row.patched_tokens ?? payload.patchedTokens ?? 0,
    ),
    reductionPct: Number(
      row.reductionPct ?? row.reduction_pct ?? payload.reductionPct ?? 0,
    ),
    diffSha256: String(
      row.diffSha256 ?? row.diff_sha256 ?? payload.diffSha256 ?? sha256Hex(""),
    ),
    unifiedDiff: String(
      row.unifiedDiff ?? row.unified_diff ?? payload.unifiedDiff ?? "",
    ),
    createdBy: String(
      row.createdBy ?? row.created_by ?? payload.createdBy ?? "",
    ),
    createdAt: String(
      row.createdAt ??
        row.created_at ??
        payload.createdAt ??
        new Date().toISOString(),
    ),
  };
}

export class AstSurgicalPatcherService {
  public readonly featureRepo: DrizzleFeatureStateRepository<
    typeof schema.websiteBuilderAstSurgicalPatcherF45
  >;
  public readonly operationRepo: DrizzlePatchOperationRepository;
  public readonly circuitBreaker: TenantCircuitBreaker;

  constructor(options: AstSurgicalPatcherServiceOptions) {
    this.featureRepo = new DrizzleFeatureStateRepository(
      options.db,
      schema.websiteBuilderAstSurgicalPatcherF45,
    );
    this.operationRepo = new DrizzlePatchOperationRepository(options.db);
    this.circuitBreaker =
      options.circuitBreaker ?? new TenantCircuitBreaker(5, 30_000);
  }

  public async createPatcher(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: unknown,
  ): Promise<{
    patcher: PatcherRecord;
    event: CloudEventV1<PatcherRecord>;
    deduplicated: boolean;
  }> {
    const parsed = PatcherCreateSchema.parse(rawInput);

    // Check idempotency across existing tenant records.
    const existingRows = (await this.featureRepo.listByTenant(
      tenantId,
    )) as Array<Record<string, unknown>>;
    for (const row of existingRows) {
      const mapped = mapStateRowToPatcher(row);
      if (mapped.idempotencyKey === idempotencyKey && !mapped.deletedAt) {
        return {
          patcher: mapped,
          deduplicated: true,
          event: buildCloudEvent({
            type: `${F45_FEATURE_ID}.patcher.created`,
            source: F45_ROUTE,
            subject: mapped.id,
            tenantId,
            data: mapped,
          }),
        };
      }
    }

    const now = new Date().toISOString();
    const id = `f45_${randomUUID()}`;
    const patcherData: PatcherRecord = {
      id,
      tenantId,
      version: 1,
      status: "active",
      name: parsed.name,
      language: parsed.language,
      fuzzyMatchEnabled: parsed.fuzzyMatchEnabled,
      anchorSimilarityThreshold: parsed.anchorSimilarityThreshold,
      description: parsed.description,
      idempotencyKey,
      createdBy: actorId,
      updatedBy: actorId,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };

    const createdRes = this.featureRepo.create({
      id,
      tenantId,
      version: 1,
      status: "active",
      idempotencyKey,
      payload: patcherData,
      createdBy: actorId,
      updatedBy: actorId,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    } as never);

    const patcher = createdRes?.row
      ? mapStateRowToPatcher(
          createdRes.row as unknown as Record<string, unknown>,
        )
      : patcherData;

    return {
      patcher,
      deduplicated: false,
      event: buildCloudEvent({
        type: `${F45_FEATURE_ID}.patcher.created`,
        source: F45_ROUTE,
        subject: patcher.id,
        tenantId,
        data: patcher,
      }),
    };
  }

  public async listPatchers(tenantId: string): Promise<PatcherRecord[]> {
    const rows = (await this.featureRepo.listByTenant(tenantId)) as Array<
      Record<string, unknown>
    >;
    return rows
      .map(mapStateRowToPatcher)
      .filter((record) => record.tenantId === tenantId && !record.deletedAt);
  }

  public async getPatcher(
    tenantId: string,
    id: string,
  ): Promise<PatcherRecord | null> {
    const row = (await this.featureRepo.findById(tenantId, id)) as Record<
      string,
      unknown
    > | null;
    if (!row) return null;
    const mapped = mapStateRowToPatcher(row);
    if (mapped.tenantId !== tenantId || mapped.deletedAt) {
      return null;
    }
    return mapped;
  }

  public async updatePatcher(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): Promise<{ patcher: PatcherRecord; event: CloudEventV1<PatcherRecord> }> {
    const parsed = PatcherPatchSchema.parse(rawInput);
    const current = await this.getPatcher(tenantId, id);
    if (!current) {
      throw new PatcherNotFoundError(id);
    }

    if (current.version !== parsed.expectedVersion) {
      throw new OptimisticLockError(
        id,
        parsed.expectedVersion,
        current.version,
      );
    }

    const now = new Date().toISOString();
    const nextVersion = current.version + 1;
    const nextPatcher: PatcherRecord = {
      ...current,
      name: parsed.name ?? current.name,
      language: parsed.language ?? current.language,
      fuzzyMatchEnabled: parsed.fuzzyMatchEnabled ?? current.fuzzyMatchEnabled,
      anchorSimilarityThreshold:
        parsed.anchorSimilarityThreshold ?? current.anchorSimilarityThreshold,
      description: parsed.description ?? current.description,
      status: parsed.status ?? current.status,
      version: nextVersion,
      updatedBy: actorId,
      updatedAt: now,
    };

    const updated = this.featureRepo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: nextPatcher.status,
      payload: nextPatcher,
    }) as unknown as Record<string, unknown> | null;

    if (!updated) {
      throw new OptimisticLockError(id, parsed.expectedVersion);
    }

    const patcher = mapStateRowToPatcher(updated);
    return {
      patcher,
      event: buildCloudEvent({
        type: `${F45_FEATURE_ID}.patcher.updated`,
        source: F45_ROUTE,
        subject: patcher.id,
        tenantId,
        data: patcher,
      }),
    };
  }

  public async softDeletePatcher(
    tenantId: string,
    actorId: string,
    id: string,
  ): Promise<{
    deleted: true;
    id: string;
    event: CloudEventV1<{ id: string; deletedAt: string }>;
  }> {
    const current = await this.getPatcher(tenantId, id);
    if (!current) {
      throw new PatcherNotFoundError(id);
    }

    const now = new Date().toISOString();
    this.featureRepo.softDelete({ tenantId, id });

    return {
      deleted: true,
      id,
      event: buildCloudEvent({
        type: `${F45_FEATURE_ID}.patcher.deleted`,
        source: F45_ROUTE,
        subject: id,
        tenantId,
        data: { id, deletedAt: now },
      }),
    };
  }

  public async applyPatch(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
  ): Promise<ApplyPatchResponse> {
    const parsed = ApplyPatchSchema.parse(rawInput);

    try {
      this.circuitBreaker.assertCanExecute(tenantId);
    } catch (err) {
      if (err instanceof CircuitBreakerOpenError) {
        throw err;
      }
      throw err;
    }

    const patcher = await this.getPatcher(tenantId, parsed.patcherId);
    if (!patcher) {
      this.circuitBreaker.recordFailure(tenantId);
      throw new PatcherNotFoundError(parsed.patcherId);
    }

    const result = applySurgicalPatch({
      filePath: parsed.filePath,
      originalSource: parsed.originalSource,
      searchBlock: parsed.searchBlock,
      replaceBlock: parsed.replaceBlock,
      fuzzyMatchEnabled: patcher.fuzzyMatchEnabled,
      anchorSimilarityThreshold: patcher.anchorSimilarityThreshold,
    });

    if (result.applied) {
      this.circuitBreaker.recordSuccess(tenantId);
    } else {
      this.circuitBreaker.recordFailure(tenantId);
    }

    const now = new Date().toISOString();
    const operationId = `op_${randomUUID()}`;
    const operation: PatchOperationRecord = {
      id: operationId,
      tenantId,
      patcherId: patcher.id,
      filePath: parsed.filePath,
      matchTier: result.matchTier,
      applied: result.applied,
      originalTokens: result.originalTokens,
      patchedTokens: result.patchedTokens,
      reductionPct: result.reductionPct,
      diffSha256: result.diffSha256,
      unifiedDiff: result.unifiedDiff,
      createdBy: actorId,
      createdAt: now,
    };

    this.operationRepo.append({
      tenantId,
      patcherId: patcher.id,
      filePath: parsed.filePath,
      matchTier: result.matchTier,
      originalTokens: result.originalTokens,
      patchedTokens: result.patchedTokens,
      reductionPct: String(result.reductionPct),
      diffSha256: result.diffSha256,
    });

    const event = buildCloudEvent({
      type: result.applied
        ? `${F45_FEATURE_ID}.patch.applied`
        : `${F45_FEATURE_ID}.patch.no_match`,
      source: F45_ROUTE,
      subject: patcher.id,
      tenantId,
      data: {
        featureId: F45_FEATURE_ID,
        patcherId: patcher.id,
        operationId,
        filePath: parsed.filePath,
        matchTier: result.matchTier,
        applied: result.applied,
        reductionPct: result.reductionPct,
        diffSha256: result.diffSha256,
      },
    });

    return {
      ...result,
      operation,
      event,
    };
  }

  public async listOperations(
    tenantId: string,
    patcherId: string,
  ): Promise<PatchOperationRecord[]> {
    const patcher = await this.getPatcher(tenantId, patcherId);
    if (!patcher) {
      return [];
    }

    const rows = (await this.operationRepo.listByPatcher(
      tenantId,
      patcherId,
    )) as Array<Record<string, unknown>>;

    return rows
      .map(mapOperationRow)
      .filter((op) => op.tenantId === tenantId && op.patcherId === patcherId);
  }
}
