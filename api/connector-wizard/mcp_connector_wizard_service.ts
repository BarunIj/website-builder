import crypto from "node:crypto";
import { websiteBuilderMcpConnectorWizardF53 } from "../../src/db/prod_schema";
import {
  DrizzleConnectorHookRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  toFeatureRecord,
  type ConnectorHookRow,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  generateTypedConnectorHook,
  type McpToolDescriptor,
} from "./mcp_connector_wizard_adapter";
import {
  CreateWizardSchema,
  GenerateConnectorSchema,
  UpdateWizardSchema,
  type CreateWizardInput,
  type GenerateConnectorInput,
  type UpdateWizardInput,
  type WizardPayload,
} from "./mcp_connector_wizard_schema";

export { OptimisticLockError };

export class WizardNotFoundError extends Error {
  readonly statusCode = 404;

  constructor(wizardId: string) {
    super(`Connector wizard not found: ${wizardId}`);
    this.name = "WizardNotFoundError";
  }
}

export interface RequestContext {
  tenantId: string;
  actorId: string;
  idempotencyKey?: string;
}

export interface GenerateConnectorResult {
  hook: ConnectorHookRow;
  sdkCode: string;
  mcpTools: McpToolDescriptor[];
  proxyWrapped: boolean;
  proxyRouteCode: string | null;
  scopedTokenSha256: string | null;
  latencyMs: number;
  sloMet: boolean;
}

const FEATURE_ID = "R36-F53";

export class McpConnectorWizardService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly hookRepo: DrizzleConnectorHookRepository;
  private readonly ledger: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;
  private readonly nowMs: () => number;

  constructor(db: ProdDb, nowMs: () => number = () => Date.now()) {
    this.nowMs = nowMs;
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderMcpConnectorWizardF53 as unknown as FeatureStateTable,
    );
    this.hookRepo = new DrizzleConnectorHookRepository(db);
    this.ledger = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createWizard(
    ctx: RequestContext,
    rawInput: CreateWizardInput,
  ): { record: FeatureRecord<WizardPayload>; deduplicated: boolean } {
    const start = this.nowMs();
    const parsed = CreateWizardSchema.parse(rawInput);

    const payload: WizardPayload = {
      name: parsed.name,
      defaultProvider: parsed.defaultProvider,
      autoWrapServerProxyOnCors: parsed.autoWrapServerProxyOnCors,
      hookSloMs: parsed.hookSloMs,
    };

    const { row, deduplicated } = this.repo.create({
      tenantId: ctx.tenantId,
      idempotencyKey: ctx.idempotencyKey ?? `f53_${crypto.randomUUID()}`,
      status: "active",
      payload,
      nowMs: start,
    });

    this.breaker.recordSuccess(ctx.tenantId);
    this.ledger.record({
      tenantId: ctx.tenantId,
      actorId: ctx.actorId,
      featureId: FEATURE_ID,
      operation: "create_wizard",
      units: 1,
      latencyMs: Math.max(0, this.nowMs() - start),
      statusCode: deduplicated ? 200 : 201,
      nowMs: start,
    });

    return { record: toFeatureRecord<WizardPayload>(row), deduplicated };
  }

  getWizard(
    ctx: RequestContext,
    wizardId: string,
  ): FeatureRecord<WizardPayload> {
    const start = this.nowMs();
    const row = this.repo.findById(ctx.tenantId, wizardId);
    if (!row) {
      throw new WizardNotFoundError(wizardId);
    }

    this.breaker.recordSuccess(ctx.tenantId);
    this.ledger.record({
      tenantId: ctx.tenantId,
      actorId: ctx.actorId,
      featureId: FEATURE_ID,
      operation: "get_wizard",
      units: 1,
      latencyMs: Math.max(0, this.nowMs() - start),
      statusCode: 200,
      nowMs: start,
    });

    return toFeatureRecord<WizardPayload>(row);
  }

  listWizards(ctx: RequestContext): FeatureRecord<WizardPayload>[] {
    const start = this.nowMs();
    const rows = this.repo.listByTenant(ctx.tenantId);

    this.breaker.recordSuccess(ctx.tenantId);
    this.ledger.record({
      tenantId: ctx.tenantId,
      actorId: ctx.actorId,
      featureId: FEATURE_ID,
      operation: "list_wizards",
      units: 1,
      latencyMs: Math.max(0, this.nowMs() - start),
      statusCode: 200,
      nowMs: start,
    });

    return rows.map((row) => toFeatureRecord<WizardPayload>(row));
  }

  updateWizard(
    ctx: RequestContext,
    wizardId: string,
    rawInput: UpdateWizardInput,
  ): FeatureRecord<WizardPayload> {
    const start = this.nowMs();
    const parsed = UpdateWizardSchema.parse(rawInput);

    const existing = this.repo.findById(ctx.tenantId, wizardId);
    if (!existing) {
      throw new WizardNotFoundError(wizardId);
    }

    const existingRecord = toFeatureRecord<WizardPayload>(existing);
    const nextPayload: WizardPayload = {
      ...existingRecord.payload,
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.autoWrapServerProxyOnCors !== undefined
        ? { autoWrapServerProxyOnCors: parsed.autoWrapServerProxyOnCors }
        : {}),
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId: ctx.tenantId,
      id: wizardId,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: nextPayload,
      nowMs: start,
    });

    if (!updated) {
      throw new WizardNotFoundError(wizardId);
    }

    this.breaker.recordSuccess(ctx.tenantId);
    this.ledger.record({
      tenantId: ctx.tenantId,
      actorId: ctx.actorId,
      featureId: FEATURE_ID,
      operation: "update_wizard",
      units: 1,
      latencyMs: Math.max(0, this.nowMs() - start),
      statusCode: 200,
      nowMs: start,
    });

    return toFeatureRecord<WizardPayload>(updated);
  }

  softDeleteWizard(ctx: RequestContext, wizardId: string): boolean {
    const start = this.nowMs();
    const deleted = this.repo.softDelete({
      tenantId: ctx.tenantId,
      id: wizardId,
      nowMs: start,
    });
    if (!deleted) {
      throw new WizardNotFoundError(wizardId);
    }

    this.breaker.recordSuccess(ctx.tenantId);
    this.ledger.record({
      tenantId: ctx.tenantId,
      actorId: ctx.actorId,
      featureId: FEATURE_ID,
      operation: "delete_wizard",
      units: 1,
      latencyMs: Math.max(0, this.nowMs() - start),
      statusCode: 200,
      nowMs: start,
    });

    return true;
  }

  generateConnector(
    ctx: RequestContext,
    rawInput: GenerateConnectorInput,
  ): GenerateConnectorResult {
    const start = this.nowMs();
    const parsed = GenerateConnectorSchema.parse(rawInput);

    const existing = this.repo.findById(ctx.tenantId, parsed.wizardId);
    if (!existing) {
      throw new WizardNotFoundError(parsed.wizardId);
    }

    const wizard = toFeatureRecord<WizardPayload>(existing);
    const generated = generateTypedConnectorHook({
      wizardId: parsed.wizardId,
      provider: parsed.provider,
      baseUrl: parsed.baseUrl,
      operations: parsed.operations,
      corsBlocked: parsed.corsBlocked,
      autoWrapServerProxyOnCors: wizard.payload.autoWrapServerProxyOnCors,
      scopedDevToken: parsed.scopedDevToken,
    });

    const latencyMs = Math.max(0, this.nowMs() - start);
    const sloMet = latencyMs < wizard.payload.hookSloMs;

    const hook = this.hookRepo.append({
      tenantId: ctx.tenantId,
      wizardId: parsed.wizardId,
      provider: parsed.provider,
      proxyWrapped: generated.proxyWrapped,
      operationsCount: parsed.operations.length,
      latencyMs,
      hookSha256: generated.hookSha256,
      nowMs: start,
    });

    this.breaker.recordSuccess(ctx.tenantId);
    this.ledger.record({
      tenantId: ctx.tenantId,
      actorId: ctx.actorId,
      featureId: FEATURE_ID,
      operation: "generate_connector",
      units: parsed.operations.length,
      latencyMs,
      statusCode: 201,
      nowMs: start,
    });

    return {
      hook,
      sdkCode: generated.sdkCode,
      mcpTools: generated.mcpTools,
      proxyWrapped: generated.proxyWrapped,
      proxyRouteCode: generated.proxyRouteCode,
      scopedTokenSha256: generated.scopedTokenSha256,
      latencyMs,
      sloMet,
    };
  }

  listHooks(
    ctx: RequestContext,
    wizardId: string,
    limit = 200,
  ): ConnectorHookRow[] {
    const start = this.nowMs();
    const existing = this.repo.findById(ctx.tenantId, wizardId);
    if (!existing) {
      throw new WizardNotFoundError(wizardId);
    }

    const hooks = this.hookRepo.listByWizard(ctx.tenantId, wizardId, limit);

    this.breaker.recordSuccess(ctx.tenantId);
    this.ledger.record({
      tenantId: ctx.tenantId,
      actorId: ctx.actorId,
      featureId: FEATURE_ID,
      operation: "list_hooks",
      units: 1,
      latencyMs: Math.max(0, this.nowMs() - start),
      statusCode: 200,
      nowMs: start,
    });

    return hooks;
  }
}
