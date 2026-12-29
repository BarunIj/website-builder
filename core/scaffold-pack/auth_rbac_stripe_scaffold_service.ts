import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderAuthRbacStripeScaffoldF50 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleScaffoldRunRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  toFeatureRecord,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
  type ScaffoldRunRow,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  generateOwaspHardenedScaffold,
  type GeneratedScaffoldFile,
  type OwaspCheckResult,
  type WebhookSimulationResult,
} from "./auth_rbac_stripe_scaffold_adapter";
import {
  CreateScaffoldPackSchema,
  GenerateScaffoldSchema,
  UpdateScaffoldPackSchema,
  type CreateScaffoldPackInput,
  type GenerateScaffoldInput,
  type ScaffoldPackPayload,
  type UpdateScaffoldPackInput,
} from "./auth_rbac_stripe_scaffold_schema";

export { OptimisticLockError };

export class ScaffoldPackNotFoundError extends Error {
  readonly code = "SCAFFOLD_PACK_NOT_FOUND";
  constructor(id: string) {
    super(
      `Auth/RBAC/Stripe scaffold pack '${id}' was not found for this tenant.`,
    );
    this.name = "ScaffoldPackNotFoundError";
  }
}

export interface GenerateScaffoldServiceResult {
  run: ScaffoldRunRow;
  files: GeneratedScaffoldFile[];
  owaspChecks: OwaspCheckResult[];
  webhookSimulation: WebhookSimulationResult | null;
  sloMet: boolean;
  replayed: boolean;
}

const SCAFFOLD_SLO_MS = 30_000;

export class AuthRbacStripeScaffoldService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly runRepo: DrizzleScaffoldRunRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;
  private readonly genIdemCache = new Map<
    string,
    GenerateScaffoldServiceResult
  >();

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderAuthRbacStripeScaffoldF50 as unknown as FeatureStateTable,
    );
    this.runRepo = new DrizzleScaffoldRunRepository(db);
    this.usageRepo = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createPack(
    tenantId: string,
    actorId: string,
    rawInput: CreateScaffoldPackInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<ScaffoldPackPayload>; replayed: boolean } {
    const parsed = CreateScaffoldPackSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f50_${crypto.randomUUID()}`;
    const payload: ScaffoldPackPayload = {
      name: parsed.name,
      authProvider: parsed.authProvider,
      billingProvider: parsed.billingProvider,
      rbacRoles: parsed.rbacRoles,
      enableR22RebacHook: parsed.enableR22RebacHook,
      enableLocalStripeCliMock: parsed.enableLocalStripeCliMock,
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
        featureId: "R36-F50",
        operation: "create_scaffold_pack",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }

    return {
      record: toFeatureRecord<ScaffoldPackPayload>(row),
      replayed: deduplicated,
    };
  }

  getPack(
    tenantId: string,
    id: string,
  ): FeatureRecord<ScaffoldPackPayload> | null {
    const row = this.repo.findById(tenantId, id);
    return row ? toFeatureRecord<ScaffoldPackPayload>(row) : null;
  }

  listPacks(tenantId: string): FeatureRecord<ScaffoldPackPayload>[] {
    return this.repo
      .listByTenant(tenantId)
      .map((row) => toFeatureRecord<ScaffoldPackPayload>(row));
  }

  updatePack(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateScaffoldPackInput,
  ): FeatureRecord<ScaffoldPackPayload> {
    const parsed = UpdateScaffoldPackSchema.parse(rawInput);
    const current = this.getPack(tenantId, id);
    if (!current) {
      throw new ScaffoldPackNotFoundError(id);
    }

    const t0 = performance.now();
    const updatedPayload: ScaffoldPackPayload = {
      ...current.payload,
      name: parsed.name ?? current.payload.name,
      authProvider: parsed.authProvider ?? current.payload.authProvider,
      rbacRoles: parsed.rbacRoles ?? current.payload.rbacRoles,
      enableLocalStripeCliMock:
        parsed.enableLocalStripeCliMock ??
        current.payload.enableLocalStripeCliMock,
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
      throw new ScaffoldPackNotFoundError(id);
    }

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F50",
      operation: "update_scaffold_pack",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return toFeatureRecord<ScaffoldPackPayload>(updated);
  }

  softDeletePack(
    tenantId: string,
    actorId: string,
    id: string,
  ): { id: string } {
    const t0 = performance.now();
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });
    if (!deleted) {
      throw new ScaffoldPackNotFoundError(id);
    }
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F50",
      operation: "delete_scaffold_pack",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });
    return { id };
  }

  generateScaffold(
    tenantId: string,
    actorId: string,
    rawInput: GenerateScaffoldInput,
    idempotencyKey?: string,
  ): GenerateScaffoldServiceResult {
    const parsed = GenerateScaffoldSchema.parse(rawInput);
    if (idempotencyKey) {
      const cached = this.genIdemCache.get(`${tenantId}:${idempotencyKey}`);
      if (cached) {
        return { ...cached, replayed: true };
      }
    }

    const pack = this.getPack(tenantId, parsed.packId);
    if (!pack) {
      throw new ScaffoldPackNotFoundError(parsed.packId);
    }

    const t0 = performance.now();
    const generated = generateOwaspHardenedScaffold({
      appName: parsed.appName,
      authProvider: pack.payload.authProvider,
      billingProvider: pack.payload.billingProvider,
      rbacRoles: pack.payload.rbacRoles,
      enableR22RebacHook: pack.payload.enableR22RebacHook,
      enableLocalStripeCliMock: pack.payload.enableLocalStripeCliMock,
      stripeWebhookSecret: parsed.stripeWebhookSecret,
      simulateWebhookEvent: parsed.simulateWebhookEvent,
      nowSec: Math.floor(this.nowMs() / 1000),
    });
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    const sloMet = latencyMs <= SCAFFOLD_SLO_MS;
    this.breaker.recordSuccess(tenantId);

    const owaspPassedCount = generated.owaspChecks.filter(
      (c) => c.passed,
    ).length;
    const webhookVerified = generated.webhookSimulation
      ? generated.webhookSimulation.verified
      : true;

    const run = this.runRepo.append({
      tenantId,
      packId: pack.id,
      authProvider: pack.payload.authProvider,
      billingProvider: pack.payload.billingProvider,
      filesGenerated: generated.files.length,
      owaspChecksPassed: owaspPassedCount,
      webhookVerified,
      latencyMs,
      manifestSha256: generated.manifestSha256,
      nowMs: this.nowMs(),
    });

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F50",
      operation: "generate_scaffold",
      units: generated.files.length,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    const result: GenerateScaffoldServiceResult = {
      run,
      files: generated.files,
      owaspChecks: generated.owaspChecks,
      webhookSimulation: generated.webhookSimulation,
      sloMet,
      replayed: false,
    };
    if (idempotencyKey) {
      this.genIdemCache.set(`${tenantId}:${idempotencyKey}`, result);
    }
    return result;
  }

  listRuns(tenantId: string, packId: string): ScaffoldRunRow[] {
    return this.runRepo.listByPack(tenantId, packId);
  }
}
