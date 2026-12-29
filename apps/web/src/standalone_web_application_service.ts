import * as schema from "../../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  type FeatureStateRow,
  type ProdDb,
} from "../../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  TenantCircuitBreaker,
} from "../../../src/server/prod/runtime_primitives";
import {
  buildStandaloneBootstrapPayload,
  type CoreWebVitalsBudget,
  type RouteManifestEntry,
} from "./standalone_web_application_adapter";
import {
  BootstrapSessionSchema,
  F38_CLOUD_EVENT_TYPE,
  F38_CONTRACT,
  F38_FEATURE_ID,
  WebSessionCreateSchema,
  WebSessionPatchSchema,
} from "./standalone_web_application_schema";

export interface StandaloneBootstrapResult {
  routes: RouteManifestEntry[];
  webVitalsBudget: CoreWebVitalsBudget;
  wcagCompliant: boolean;
  standaloneMode: boolean;
  degraded: boolean;
  checksumSha256: string;
}

export class StandaloneWebAppService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(params: { db: ProdDb; circuitBreaker?: TenantCircuitBreaker }) {
    this.repo = new DrizzleFeatureStateRepository(
      params.db,
      schema.websiteBuilderWebWorkspaceSessionsF38,
    );
    this.breaker =
      params.circuitBreaker ?? new TenantCircuitBreaker(5, 30_000, 30_000);
  }

  createSession(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: unknown,
  ): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope<unknown>;
  } {
    const parsed = WebSessionCreateSchema.parse(rawInput);
    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey,
      status: "active",
      payload: { ...parsed, actorId },
    });
    this.breaker.recordSuccess(tenantId);

    const event = buildCloudEvent({
      type: F38_CLOUD_EVENT_TYPE,
      source: `urn:atelier:${F38_FEATURE_ID}:${tenantId}`,
      subject: row.id,
      data: {
        featureId: F38_FEATURE_ID,
        contract: F38_CONTRACT,
        sessionId: row.id,
        userId: parsed.userId,
        activeRoute: parsed.activeRoute,
        theme: parsed.theme,
        commandPaletteEnabled: parsed.commandPaletteEnabled,
        onboardingStep: parsed.onboardingStep,
        deduplicated,
      },
    });
    return { row, deduplicated, event };
  }

  listSessions(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.repo.listByTenant(tenantId, limit);
  }

  getSession(tenantId: string, id: string): FeatureStateRow | null {
    return this.repo.findById(tenantId, id);
  }

  updateSession(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): FeatureStateRow | null {
    const parsed = WebSessionPatchSchema.parse(rawInput);
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return null;

    const prev = JSON.parse(existing.payloadJson) as Record<string, unknown>;
    const nextPayload = {
      ...prev,
      updatedBy: actorId,
      ...(parsed.activeRoute !== undefined
        ? { activeRoute: parsed.activeRoute }
        : {}),
      ...(parsed.onboardingStep !== undefined
        ? { onboardingStep: parsed.onboardingStep }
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

  softDeleteSession(
    tenantId: string,
    actorId: string,
    id: string,
  ): { deleted: boolean; actorId: string } {
    return { deleted: this.repo.softDelete({ tenantId, id }), actorId };
  }

  bootstrap(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
  ): StandaloneBootstrapResult {
    const parsed = BootstrapSessionSchema.parse(rawInput ?? {});
    const breakerOpen = this.breaker.isOpen(tenantId);
    const sessionMissing =
      parsed.sessionId !== undefined &&
      this.repo.findById(tenantId, parsed.sessionId) === null;
    const degraded = breakerOpen || sessionMissing;

    if (!degraded) {
      this.breaker.recordSuccess(tenantId);
    }

    const payload = buildStandaloneBootstrapPayload({
      sessionId: parsed.sessionId,
      featureFlags: {
        ...parsed.featureFlags,
        ...(actorId ? { authenticatedBootstrap: true } : {}),
      },
      standaloneMode: true,
      degraded,
    });

    return {
      routes: payload.routes,
      webVitalsBudget: payload.webVitalsBudget,
      wcagCompliant: payload.wcagCompliant,
      standaloneMode: payload.standaloneMode,
      degraded: payload.degraded,
      checksumSha256: payload.checksumSha256,
    };
  }
}
