import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type FeatureStateRow,
  OptimisticLockError,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  assertValidStageTransition,
  F19_CONTRACT,
  parseAndHydrateImport,
} from "./zero_friction_importer_interactive_templates_adapter";
import {
  F19_CLOUD_EVENT_TYPE,
  F19_FEATURE_ID,
  type HydratedImportPreview,
  type ImportPreviewInput,
  ImportPreviewInputSchema,
  type OnboardingCreateInput,
  OnboardingCreateSchema,
  type OnboardingPatchInput,
  OnboardingPatchSchema,
  type OnboardingPayload,
  type OnboardingStage,
} from "./zero_friction_importer_interactive_templates_schema";

export { OptimisticLockError };

export interface CreateOnboardingResult {
  row: FeatureStateRow;
  deduplicated: boolean;
  degraded: boolean;
  event: CloudEventEnvelope;
  latencyMs: number;
}

export interface PreviewImportResult {
  contract: typeof F19_CONTRACT;
  preview: HydratedImportPreview;
  latencyMs: number;
}

export interface UpdateOnboardingResult {
  row: FeatureStateRow;
  event: CloudEventEnvelope;
  latencyMs: number;
}

export class ZeroFrictionImporterOnboardingService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly usageLedger: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    repo: DrizzleFeatureStateRepository,
    usageLedger: DrizzleUsageLedgerRepository,
    breaker?: TenantCircuitBreaker,
  ) {
    this.repo = repo;
    this.usageLedger = usageLedger;
    this.breaker = breaker ?? new TenantCircuitBreaker();
  }

  private async recordUsageSafe(
    tenantId: string,
    actorId: string,
    operation: string,
    units: number,
  ): Promise<void> {
    const ledger = this.usageLedger as unknown as {
      record?: (entry: Record<string, unknown>) => Promise<unknown> | unknown;
    };
    if (typeof ledger.record === "function") {
      await ledger.record({
        tenantId,
        actorId,
        featureId: F19_FEATURE_ID,
        operation,
        units,
        latencyMs: 1,
        statusCode: 200,
      });
    }
  }

  async create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: OnboardingCreateInput;
  }): Promise<CreateOnboardingResult> {
    const started = performance.now();
    const parsed = OnboardingCreateSchema.parse(params.input);

    const preview = parseAndHydrateImport({
      sourceType: parsed.sourceType,
      templateId: parsed.templateId,
      rawManifest: parsed.rawManifest,
      brandTokens: parsed.brandTokens,
    });

    const breakerOpen =
      typeof (this.breaker as unknown as { isOpen?: (t: string) => boolean })
        .isOpen === "function"
        ? (
            this.breaker as unknown as { isOpen: (t: string) => boolean }
          ).isOpen(params.tenantId)
        : false;

    const degraded =
      Boolean(parsed.simulateDegraded) || breakerOpen || !preview.lcpSlaPassed;

    const finalStage: OnboardingStage = degraded
      ? "degraded_fallback"
      : parsed.targetStage;

    const degradedReason = parsed.simulateDegraded
      ? "simulated_degraded_mode"
      : breakerOpen
        ? "tenant_circuit_breaker_open"
        : !preview.lcpSlaPassed
          ? `lcp_budget_exceeded:${preview.estimatedLcpMs}ms>=${preview.lcpBudgetMs}ms`
          : undefined;

    const payload: OnboardingPayload = {
      featureId: F19_FEATURE_ID,
      contract: F19_CONTRACT,
      projectName: parsed.projectName,
      stage: finalStage,
      sourceType: parsed.sourceType,
      templateId: preview.templateId,
      preview,
      degraded,
      ...(degradedReason ? { degradedReason } : {}),
      updatedAt: new Date().toISOString(),
      updatedBy: params.actorId,
    };

    const created = await this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status: finalStage,
      payload,
    });

    const row: FeatureStateRow =
      "row" in created && created.row
        ? (created.row as FeatureStateRow)
        : (created as unknown as FeatureStateRow);
    const deduplicated =
      "deduplicated" in created ? Boolean(created.deduplicated) : false;

    await this.recordUsageSafe(
      params.tenantId,
      params.actorId,
      "onboarding.create",
      1,
    );

    const event = buildCloudEvent({
      type: F19_CLOUD_EVENT_TYPE,
      source: `/tenants/${params.tenantId}/features/${F19_FEATURE_ID}`,
      subject: row.id,
      data: {
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F19_FEATURE_ID,
        contract: F19_CONTRACT,
        action: deduplicated ? "onboarding.deduplicated" : "onboarding.created",
        stage: finalStage,
        templateId: preview.templateId,
        degraded,
        lcpSlaPassed: preview.lcpSlaPassed,
        estimatedLcpMs: preview.estimatedLcpMs,
        blueprintDigestSha256: preview.blueprintDigestSha256,
      },
    });

    return {
      row,
      deduplicated,
      degraded,
      event,
      latencyMs: Math.max(0, Math.round(performance.now() - started)),
    };
  }

  async previewImport(params: {
    tenantId: string;
    actorId: string;
    input: ImportPreviewInput;
  }): Promise<PreviewImportResult> {
    const started = performance.now();
    const parsed = ImportPreviewInputSchema.parse(params.input);

    const preview = parseAndHydrateImport({
      sourceType: parsed.sourceType,
      templateId: parsed.templateId,
      rawManifest: parsed.rawManifest,
      brandTokens: parsed.brandTokens,
    });

    await this.recordUsageSafe(
      params.tenantId,
      params.actorId,
      "onboarding.preview_import",
      1,
    );

    return {
      contract: F19_CONTRACT,
      preview,
      latencyMs: Math.max(0, Math.round(performance.now() - started)),
    };
  }

  async list(tenantId: string): Promise<FeatureStateRow[]> {
    return this.repo.listByTenant(tenantId);
  }

  async getById(tenantId: string, id: string): Promise<FeatureStateRow | null> {
    return this.repo.findById(tenantId, id);
  }

  async findOwnerTenantById(id: string): Promise<string | null> {
    return this.repo.findOwnerTenantById(id);
  }

  async update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: OnboardingPatchInput;
  }): Promise<UpdateOnboardingResult> {
    const started = performance.now();
    const parsed = OnboardingPatchSchema.parse(params.input);

    const existing = await this.repo.findById(params.tenantId, params.id);
    if (!existing) {
      throw new Error(
        `Onboarding record "${params.id}" not found for tenant "${params.tenantId}".`,
      );
    }

    const existingPayload = JSON.parse(
      existing.payloadJson,
    ) as OnboardingPayload;
    const currentStage: OnboardingStage =
      (existingPayload?.stage as OnboardingStage) ??
      (existing.status as OnboardingStage) ??
      "welcome";

    const nextStage: OnboardingStage = parsed.nextStage ?? currentStage;
    assertValidStageTransition(currentStage, nextStage);

    const mergedBrandTokens = parsed.brandTokens
      ? { ...existingPayload.preview.brandTokens, ...parsed.brandTokens }
      : existingPayload.preview.brandTokens;

    const updatedPayload: OnboardingPayload = {
      ...existingPayload,
      stage: nextStage,
      degraded: nextStage === "degraded_fallback",
      preview: {
        ...existingPayload.preview,
        brandTokens: mergedBrandTokens,
      },
      updatedAt: new Date().toISOString(),
      updatedBy: params.actorId,
    };

    const updatedRow = await this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: parsed.expectedVersion,
      status: nextStage,
      payload: updatedPayload,
    });

    if (!updatedRow) {
      throw new Error(`Onboarding record ${params.id} update failed.`);
    }
    const row = updatedRow;
    await this.recordUsageSafe(
      params.tenantId,
      params.actorId,
      "onboarding.update",
      1,
    );

    const event = buildCloudEvent({
      type: F19_CLOUD_EVENT_TYPE,
      source: `/tenants/${params.tenantId}/features/${F19_FEATURE_ID}`,
      subject: row.id,
      data: {
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F19_FEATURE_ID,
        contract: F19_CONTRACT,
        action: "onboarding.updated",
        previousStage: currentStage,
        stage: nextStage,
        version: row.version,
      },
    });

    return {
      row,
      event,
      latencyMs: Math.max(0, Math.round(performance.now() - started)),
    };
  }

  async softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
  }): Promise<{ deleted: boolean }> {
    const deleted = await this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    await this.recordUsageSafe(
      params.tenantId,
      params.actorId,
      "onboarding.soft_delete",
      1,
    );
    return { deleted: Boolean(deleted) };
  }

  async streamSse(tenantId: string, id: string): Promise<string> {
    const row = await this.repo.findById(tenantId, id);
    if (!row) {
      return formatSseStream([
        {
          id: `${id}-missing`,
          event: "onboarding.not_found",
          data: {
            tenantId,
            id,
            featureId: F19_FEATURE_ID,
            contract: F19_CONTRACT,
          },
        },
      ]);
    }

    const payload = JSON.parse(row.payloadJson) as OnboardingPayload;
    return formatSseStream([
      {
        id: `${row.id}-v${row.version}`,
        event: payload.degraded ? "onboarding.degraded" : "onboarding.state",
        data: {
          tenantId,
          id: row.id,
          featureId: F19_FEATURE_ID,
          contract: F19_CONTRACT,
          version: row.version,
          stage: payload.stage,
          degraded: payload.degraded,
          degradedReason: payload.degradedReason ?? null,
          lcpSlaPassed: payload.preview.lcpSlaPassed,
          estimatedLcpMs: payload.preview.estimatedLcpMs,
          blueprintDigestSha256: payload.preview.blueprintDigestSha256,
        },
      },
    ]);
  }
}
