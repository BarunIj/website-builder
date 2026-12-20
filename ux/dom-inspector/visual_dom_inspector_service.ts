import { websiteBuilderVisualDomInspectorF55 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleStyleOverrideRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  toFeatureRecord,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
  type StyleOverrideRow,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import { patchTailwindClassesLocally } from "./visual_dom_inspector_adapter";
import {
  ApplyStyleOverrideSchema,
  CreateInspectorSchema,
  UpdateInspectorSchema,
  type ApplyStyleOverrideInput,
  type CreateInspectorInput,
  type InspectorPayload,
  type UpdateInspectorInput,
} from "./visual_dom_inspector_schema";

export { OptimisticLockError };

export class InspectorNotFoundError extends Error {
  public readonly statusCode = 404;

  constructor(inspectorId: string) {
    super(`Visual DOM inspector not found: ${inspectorId}`);
    this.name = "InspectorNotFoundError";
  }
}

export interface ApplyOverrideResult {
  override: StyleOverrideRow;
  patchedJsx: string;
  classesPatched: number;
  llmTokensUsed: 0;
  patchSha256: string;
}

export interface VisualDomInspectorServiceOptions {
  now?: () => number;
}

export class VisualDomInspectorService {
  private readonly featureRepo: DrizzleFeatureStateRepository;
  private readonly overrideRepo: DrizzleStyleOverrideRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;
  private readonly now: () => number;

  constructor(db: ProdDb, options: VisualDomInspectorServiceOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.featureRepo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderVisualDomInspectorF55 as unknown as FeatureStateTable,
    );
    this.overrideRepo = new DrizzleStyleOverrideRepository(db);
    this.usageRepo = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.now);
  }

  createInspector(
    tenantId: string,
    actorId: string,
    rawInput: CreateInspectorInput,
    idempotencyKey: string,
  ): { record: FeatureRecord<InspectorPayload>; deduplicated: boolean } {
    const startedAt = this.now();
    const input = CreateInspectorSchema.parse(rawInput);

    const { row, deduplicated } = this.featureRepo.create({
      tenantId,
      idempotencyKey,
      status: "active",
      payload: {
        name: input.name,
        designSystemPrefix: input.designSystemPrefix,
        directLocalAstWrite: input.directLocalAstWrite,
      },
      nowMs: startedAt,
    });

    this.breaker.recordSuccess(tenantId);
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F55",
      operation: "create_inspector",
      units: deduplicated ? 0 : 1,
      latencyMs: Math.max(0, this.now() - startedAt),
      statusCode: deduplicated ? 200 : 201,
      nowMs: this.now(),
    });

    return {
      record: toFeatureRecord<InspectorPayload>(row),
      deduplicated,
    };
  }

  getInspector(
    tenantId: string,
    inspectorId: string,
  ): FeatureRecord<InspectorPayload> {
    const row = this.featureRepo.findById(tenantId, inspectorId);
    if (!row) {
      throw new InspectorNotFoundError(inspectorId);
    }
    return toFeatureRecord<InspectorPayload>(row);
  }

  listInspectors(tenantId: string): FeatureRecord<InspectorPayload>[] {
    return this.featureRepo
      .listByTenant(tenantId)
      .map((row) => toFeatureRecord<InspectorPayload>(row));
  }

  updateInspector(
    tenantId: string,
    actorId: string,
    inspectorId: string,
    rawInput: UpdateInspectorInput,
  ): FeatureRecord<InspectorPayload> {
    const startedAt = this.now();
    const input = UpdateInspectorSchema.parse(rawInput);
    const existing = this.getInspector(tenantId, inspectorId);

    const nextPayload: InspectorPayload = {
      name: input.name ?? existing.payload.name,
      designSystemPrefix: existing.payload.designSystemPrefix,
      directLocalAstWrite:
        input.directLocalAstWrite ?? existing.payload.directLocalAstWrite,
    };

    const updated = this.featureRepo.updateWithOptimisticLock({
      tenantId,
      id: inspectorId,
      expectedVersion: input.expectedVersion,
      status: input.status ?? existing.status,
      payload: nextPayload,
      nowMs: startedAt,
    });

    if (!updated) {
      throw new InspectorNotFoundError(inspectorId);
    }

    this.breaker.recordSuccess(tenantId);
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F55",
      operation: "update_inspector",
      units: 1,
      latencyMs: Math.max(0, this.now() - startedAt),
      statusCode: 200,
      nowMs: this.now(),
    });

    return toFeatureRecord<InspectorPayload>(updated);
  }

  softDeleteInspector(
    tenantId: string,
    actorId: string,
    inspectorId: string,
  ): boolean {
    const startedAt = this.now();
    const deleted = this.featureRepo.softDelete({
      tenantId,
      id: inspectorId,
      nowMs: startedAt,
    });

    if (!deleted) {
      throw new InspectorNotFoundError(inspectorId);
    }

    this.breaker.recordSuccess(tenantId);
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F55",
      operation: "delete_inspector",
      units: 1,
      latencyMs: Math.max(0, this.now() - startedAt),
      statusCode: 200,
      nowMs: this.now(),
    });

    return true;
  }

  applyOverride(
    tenantId: string,
    actorId: string,
    rawInput: ApplyStyleOverrideInput,
  ): ApplyOverrideResult {
    const startedAt = this.now();
    const input = ApplyStyleOverrideSchema.parse(rawInput);
    this.getInspector(tenantId, input.inspectorId);

    const patch = patchTailwindClassesLocally(
      input.sourceJsx,
      input.classOverrides,
    );

    const override = this.overrideRepo.append({
      tenantId,
      inspectorId: input.inspectorId,
      filePath: input.filePath,
      elementSelector: input.elementSelector,
      llmTokensUsed: 0,
      classesPatched: patch.classesPatched,
      patchSha256: patch.patchSha256,
      nowMs: startedAt,
    });

    this.breaker.recordSuccess(tenantId);
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F55",
      operation: "apply_override",
      units: 0,
      latencyMs: Math.max(0, this.now() - startedAt),
      statusCode: 200,
      nowMs: this.now(),
    });

    return {
      override,
      patchedJsx: patch.patchedJsx,
      classesPatched: patch.classesPatched,
      llmTokensUsed: 0,
      patchSha256: patch.patchSha256,
    };
  }

  listOverrides(
    tenantId: string,
    inspectorId: string,
    limit = 200,
  ): StyleOverrideRow[] {
    this.getInspector(tenantId, inspectorId);
    return this.overrideRepo.listByInspector(tenantId, inspectorId, limit);
  }
}
