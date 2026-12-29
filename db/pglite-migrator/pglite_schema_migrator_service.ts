import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderPgliteSchemaMigratorF49 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleSchemaMigrationRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  toFeatureRecord,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
  type SchemaMigrationRow,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  analyzeMigrationSql,
  createPreMigrateDump,
} from "./pglite_schema_migrator_adapter";
import {
  CreateDesignerSchema,
  PlanAndApplyMigrationSchema,
  UpdateDesignerSchema,
  type CreateDesignerInput,
  type DesignerPayload,
  type PlanAndApplyMigrationInput,
  type UpdateDesignerInput,
} from "./pglite_schema_migrator_schema";

export { OptimisticLockError };

export class DesignerNotFoundError extends Error {
  readonly code = "DESIGNER_NOT_FOUND";
  constructor(id: string) {
    super(`PGlite schema designer '${id}' was not found for this tenant.`);
    this.name = "DesignerNotFoundError";
  }
}

export class DestructiveMigrationBlockedError extends Error {
  readonly code = "DESTRUCTIVE_MIGRATION_BLOCKED";
  constructor(readonly findings: string[]) {
    super(
      `Destructive SQL statements blocked: ${findings.join(", ")}. Zero destructive drops enforced.`,
    );
    this.name = "DestructiveMigrationBlockedError";
  }
}

export interface ApplyMigrationResult {
  migration: SchemaMigrationRow;
  applied: boolean;
  destructiveBlocked: boolean;
  destructiveFindings: string[];
  backupDumpSha256: string;
  replayed: boolean;
}

export class PgliteSchemaMigratorService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly migrationRepo: DrizzleSchemaMigrationRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;
  private readonly migIdemCache = new Map<string, ApplyMigrationResult>();

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderPgliteSchemaMigratorF49 as unknown as FeatureStateTable,
    );
    this.migrationRepo = new DrizzleSchemaMigrationRepository(db);
    this.usageRepo = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createDesigner(
    tenantId: string,
    actorId: string,
    rawInput: CreateDesignerInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<DesignerPayload>; replayed: boolean } {
    const parsed = CreateDesignerSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f49_${crypto.randomUUID()}`;
    const payload: DesignerPayload = {
      name: parsed.name,
      ormDialect: parsed.ormDialect,
      pgliteWasmVersion: parsed.pgliteWasmVersion,
      blockDestructiveDrops: parsed.blockDestructiveDrops,
      autoPreMigrateDump: parsed.autoPreMigrateDump,
      status: "active",
      appliedMigrationsCount: 0,
    } as DesignerPayload;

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
        featureId: "R36-F49",
        operation: "create_designer",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }

    return {
      record: toFeatureRecord<DesignerPayload>(row),
      replayed: deduplicated,
    };
  }

  getDesigner(
    tenantId: string,
    id: string,
  ): FeatureRecord<DesignerPayload> | null {
    const row = this.repo.findById(tenantId, id);
    return row ? toFeatureRecord<DesignerPayload>(row) : null;
  }

  listDesigners(tenantId: string): FeatureRecord<DesignerPayload>[] {
    return this.repo
      .listByTenant(tenantId)
      .map((row) => toFeatureRecord<DesignerPayload>(row));
  }

  updateDesigner(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateDesignerInput,
  ): FeatureRecord<DesignerPayload> {
    const parsed = UpdateDesignerSchema.parse(rawInput);
    const current = this.getDesigner(tenantId, id);
    if (!current) {
      throw new DesignerNotFoundError(id);
    }

    const t0 = performance.now();
    const updatedPayload: DesignerPayload = {
      ...current.payload,
      name: parsed.name ?? current.payload.name,
      blockDestructiveDrops:
        parsed.blockDestructiveDrops ?? current.payload.blockDestructiveDrops,
      autoPreMigrateDump:
        parsed.autoPreMigrateDump ?? current.payload.autoPreMigrateDump,
      status: parsed.status ?? current.status,
    } as DesignerPayload;

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status,
      payload: updatedPayload,
      nowMs: this.nowMs(),
    });
    if (!updated) {
      throw new DesignerNotFoundError(id);
    }

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F49",
      operation: "update_designer",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return toFeatureRecord<DesignerPayload>(updated);
  }

  softDeleteDesigner(tenantId: string, actorId: string, id: string): void {
    const t0 = performance.now();
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });
    if (!deleted) {
      throw new DesignerNotFoundError(id);
    }
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F49",
      operation: "delete_designer",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });
  }

  applyMigration(
    tenantId: string,
    actorId: string,
    rawInput: PlanAndApplyMigrationInput,
    idempotencyKey?: string,
  ): ApplyMigrationResult {
    const parsed = PlanAndApplyMigrationSchema.parse(rawInput);
    if (idempotencyKey) {
      const cached = this.migIdemCache.get(`${tenantId}:${idempotencyKey}`);
      if (cached) {
        return { ...cached, replayed: true };
      }
    }
    const designer = this.getDesigner(tenantId, parsed.designerId);
    if (!designer) {
      throw new DesignerNotFoundError(parsed.designerId);
    }

    const t0 = performance.now();
    const dump = createPreMigrateDump(
      parsed.currentSchemaSnapshot,
      designer.id,
    );
    const analysis = analyzeMigrationSql(parsed.proposedSql);
    const destructiveBlocked =
      analysis.isDestructive && designer.payload.blockDestructiveDrops;
    const applied = !destructiveBlocked && !parsed.dryRun;
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    this.breaker.recordSuccess(tenantId);

    const migration = this.migrationRepo.append({
      tenantId,
      designerId: designer.id,
      migrationName: parsed.migrationName,
      destructiveBlocked,
      backupDumpSha256: dump.backupDumpSha256,
      sqlSha256: analysis.sqlSha256,
      applied,
      latencyMs,
      nowMs: this.nowMs(),
    });

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F49",
      operation: destructiveBlocked ? "migration_blocked" : "apply_migration",
      units: analysis.statementCount,
      latencyMs,
      statusCode: destructiveBlocked ? 422 : 200,
      nowMs: this.nowMs(),
    });

    const result: ApplyMigrationResult = {
      migration,
      applied,
      destructiveBlocked,
      destructiveFindings: analysis.destructiveFindings,
      backupDumpSha256: dump.backupDumpSha256,
      replayed: false,
    };
    if (idempotencyKey) {
      this.migIdemCache.set(`${tenantId}:${idempotencyKey}`, result);
    }
    return result;
  }

  listMigrations(tenantId: string, designerId: string): SchemaMigrationRow[] {
    return this.migrationRepo.listByDesigner(tenantId, designerId);
  }
}
