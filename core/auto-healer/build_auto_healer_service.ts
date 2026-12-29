import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderBuildAutoHealerF58 } from "../../src/db/prod_schema";
import {
  DrizzleBuildHealRunRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  toFeatureRecord,
  type BuildHealRunRow,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  CreateAutoHealerSchema,
  RunAutoHealSchema,
  UpdateAutoHealerSchema,
  type AutoHealRunResult,
  type AutoHealerPayload,
  type CreateAutoHealerInput,
  type DiagnosticItem,
  type DiagnosticSource,
  type RunAutoHealInput,
  type SurgicalPatchSuggestion,
  type UpdateAutoHealerInput,
} from "./build_auto_healer_contracts";

export { OptimisticLockError };

export class AutoHealerNotFoundError extends Error {
  public readonly statusCode = 404;

  constructor(healerId: string) {
    super(`Auto-healer not found: ${healerId}`);
    this.name = "AutoHealerNotFoundError";
  }
}

function buildSurgicalPatch(
  source: DiagnosticSource,
  diag: DiagnosticItem,
): SurgicalPatchSuggestion {
  const normalizedCode = diag.code.toUpperCase();

  if (normalizedCode === "TS2307") {
    return {
      filePath: diag.filePath,
      line: diag.line,
      code: diag.code,
      strategy: "relative_import_rewrite",
      summary: `Rewrite unresolved module import at ${diag.filePath}:${diag.line} to a valid relative path`,
      patchDiff: `@@ -${diag.line},1 +${diag.line},1 @@\n- // broken import: ${diag.message}\n+ // resolved relative import path for ${diag.filePath}`,
    };
  }

  if (normalizedCode === "TS6133" || normalizedCode.includes("UNUSED")) {
    return {
      filePath: diag.filePath,
      line: diag.line,
      code: diag.code,
      strategy: "remove_unused_import",
      summary: `Remove unused symbol/import at ${diag.filePath}:${diag.line}`,
      patchDiff: `@@ -${diag.line},1 +${diag.line},0 @@\n- // removed unused binding: ${diag.message}`,
    };
  }

  if (
    source === "vite_hmr" ||
    normalizedCode.includes("HMR") ||
    normalizedCode.includes("EXPORT")
  ) {
    return {
      filePath: diag.filePath,
      line: diag.line,
      code: diag.code,
      strategy: "named_export_fix",
      summary: `Convert incompatible default/mixed export at ${diag.filePath}:${diag.line} to a named export for HMR`,
      patchDiff: `@@ -${diag.line},1 +${diag.line},1 @@\n- // hmr boundary error: ${diag.message}\n+ export { Component }; // named export normalized`,
    };
  }

  if (source === "oxlint" || normalizedCode.startsWith("OX")) {
    return {
      filePath: diag.filePath,
      line: diag.line,
      code: diag.code,
      strategy: "lint_autofix",
      summary: `Apply deterministic oxlint autofix for ${diag.code} at ${diag.filePath}:${diag.line}`,
      patchDiff: `@@ -${diag.line},1 +${diag.line},1 @@\n- // lint issue (${diag.code}): ${diag.message}\n+ // applied deterministic oxlint fix`,
    };
  }

  return {
    filePath: diag.filePath,
    line: diag.line,
    code: diag.code,
    strategy: "type_guard_narrowing",
    summary: `Apply surgical type narrowing patch for ${diag.code} at ${diag.filePath}:${diag.line}`,
    patchDiff: `@@ -${diag.line},1 +${diag.line},1 @@\n- // diagnostic (${diag.code}): ${diag.message}\n+ // narrowed type guard applied`,
  };
}

export class BuildAutoHealerService {
  private readonly stateRepo: DrizzleFeatureStateRepository;
  private readonly healRunRepo: DrizzleBuildHealRunRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly nowMs: () => number;

  constructor(db: ProdDb, nowMs: () => number = () => Date.now()) {
    this.nowMs = nowMs;
    this.stateRepo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderBuildAutoHealerF58 as unknown as FeatureStateTable,
    );
    this.healRunRepo = new DrizzleBuildHealRunRepository(db);
    this.usageRepo = new DrizzleUsageLedgerRepository(db);
    this.circuitBreaker = new TenantCircuitBreaker(
      5,
      30_000,
      30_000,
      this.nowMs,
    );
  }

  public createHealer(
    tenantId: string,
    actorId: string,
    rawInput: CreateAutoHealerInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<AutoHealerPayload>; replayed: boolean } {
    const startMs = performance.now();
    const parsed = CreateAutoHealerSchema.parse(rawInput);

    const payload: AutoHealerPayload = {
      name: parsed.name,
      maxAttempts: parsed.maxAttempts,
      rollbackOnLoop: parsed.rollbackOnLoop,
      watchSources: [...parsed.watchSources],
      targetAutoFixRatePct: parsed.targetAutoFixRatePct,
      status: "active",
    };

    const { row, deduplicated } = this.stateRepo.create({
      tenantId,
      idempotencyKey: idempotencyKey ?? `f58_${crypto.randomUUID()}`,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });

    const record = toFeatureRecord<AutoHealerPayload>(row);
    const latencyMs = Math.max(0, Math.round(performance.now() - startMs));

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F58",
      operation: "create_healer",
      units: 1,
      latencyMs,
      statusCode: deduplicated ? 200 : 201,
      nowMs: this.nowMs(),
    });

    return { record, replayed: deduplicated };
  }

  public getHealer(
    tenantId: string,
    id: string,
  ): FeatureRecord<AutoHealerPayload> {
    const row = this.stateRepo.findById(tenantId, id);
    if (!row || row.deletedAt !== null) {
      throw new AutoHealerNotFoundError(id);
    }
    return toFeatureRecord<AutoHealerPayload>(row);
  }

  public listHealers(
    tenantId: string,
    limit = 50,
  ): FeatureRecord<AutoHealerPayload>[] {
    return this.stateRepo
      .listByTenant(tenantId, limit)
      .filter((row) => row.deletedAt === null)
      .map((row) => toFeatureRecord<AutoHealerPayload>(row));
  }

  public updateHealer(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateAutoHealerInput,
  ): FeatureRecord<AutoHealerPayload> {
    const startMs = performance.now();
    const parsed = UpdateAutoHealerSchema.parse(rawInput);
    const existing = this.getHealer(tenantId, id);

    const nextPayload: AutoHealerPayload = {
      name: parsed.name ?? existing.payload.name,
      maxAttempts: parsed.maxAttempts ?? existing.payload.maxAttempts,
      rollbackOnLoop: parsed.rollbackOnLoop ?? existing.payload.rollbackOnLoop,
      watchSources: parsed.watchSources
        ? [...parsed.watchSources]
        : existing.payload.watchSources,
      targetAutoFixRatePct:
        parsed.targetAutoFixRatePct ?? existing.payload.targetAutoFixRatePct,
      status: parsed.status ?? existing.payload.status,
    };

    const updated = this.stateRepo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: nextPayload.status,
      payload: nextPayload,
      nowMs: this.nowMs(),
    });

    if (!updated) {
      throw new AutoHealerNotFoundError(id);
    }
    const record = toFeatureRecord<AutoHealerPayload>(updated);
    const latencyMs = Math.max(0, Math.round(performance.now() - startMs));

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F58",
      operation: "update_healer",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return record;
  }

  public deleteHealer(
    tenantId: string,
    actorId: string,
    id: string,
  ): FeatureRecord<AutoHealerPayload> {
    const startMs = performance.now();
    const existing = this.getHealer(tenantId, id);

    const now = this.nowMs();
    const deleted = this.stateRepo.softDelete({
      tenantId,
      id,
      nowMs: now,
    });
    if (!deleted) {
      throw new AutoHealerNotFoundError(existing.id);
    }

    const record: FeatureRecord<AutoHealerPayload> = {
      ...existing,
      deletedAt: now,
    };
    const latencyMs = Math.max(0, Math.round(performance.now() - startMs));

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F58",
      operation: "delete_healer",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return record;
  }

  public runAutoHeal(
    tenantId: string,
    actorId: string,
    healerId: string,
    rawInput: RunAutoHealInput,
  ): AutoHealRunResult {
    const startMs = performance.now();
    const parsed = RunAutoHealSchema.parse(rawInput);
    const healer = this.getHealer(tenantId, healerId);

    const errorsDetected = parsed.diagnostics.length;
    const exceededMaxAttempts =
      parsed.attemptNumber > healer.payload.maxAttempts;

    let rolledBack = false;
    let rollbackTarget: string | null = null;
    let errorsFixed = 0;
    let patches: SurgicalPatchSuggestion[] = [];

    if (exceededMaxAttempts) {
      rolledBack = healer.payload.rollbackOnLoop;
      errorsFixed = 0;
      rollbackTarget = parsed.checkpointSha;
      this.circuitBreaker.recordFailure(tenantId);
    } else {
      patches = parsed.diagnostics
        .filter((diag) => diag.fixable)
        .map((diag) => buildSurgicalPatch(parsed.diagnosticSource, diag));
      errorsFixed = patches.length;
      this.circuitBreaker.recordSuccess(tenantId);
    }

    const unfixableCount = errorsDetected - errorsFixed;
    const autoFixRatePct = Math.round((errorsFixed / errorsDetected) * 100);
    const meetsTargetRate =
      !rolledBack && autoFixRatePct >= healer.payload.targetAutoFixRatePct;

    const latencyMs = Math.max(0, Math.round(performance.now() - startMs));

    const healSha256 = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          tenantId,
          healerId,
          diagnosticSource: parsed.diagnosticSource,
          attemptNumber: parsed.attemptNumber,
          checkpointSha: parsed.checkpointSha,
          errorsDetected,
          errorsFixed,
          rolledBack,
          patches,
        }),
      )
      .digest("hex");

    const runRow = this.healRunRepo.append({
      tenantId,
      healerId,
      diagnosticSource: parsed.diagnosticSource,
      attemptNumber: parsed.attemptNumber,
      errorsDetected,
      errorsFixed,
      rolledBack,
      latencyMs,
      healSha256,
      nowMs: this.nowMs(),
    });

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F58",
      operation: "run_auto_heal",
      units: errorsDetected,
      latencyMs,
      statusCode: rolledBack ? 422 : 200,
      nowMs: this.nowMs(),
    });

    return {
      runId: runRow.id,
      healerId,
      diagnosticSource: parsed.diagnosticSource,
      attemptNumber: parsed.attemptNumber,
      errorsDetected,
      errorsFixed,
      unfixableCount,
      autoFixRatePct,
      meetsTargetRate,
      rolledBack,
      rollbackTarget,
      latencyMs,
      healSha256,
      patches,
      createdAtMs: runRow.createdAt,
    };
  }

  public listHealRuns(
    tenantId: string,
    healerId: string,
    limit = 50,
  ): BuildHealRunRow[] {
    this.getHealer(tenantId, healerId);
    return this.healRunRepo.listByHealer(tenantId, healerId, limit);
  }
}
