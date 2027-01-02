import type {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  FeatureStateRow,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  compileFrozenSdkBundle,
  F16_CONTRACT,
  type GeneratedSdkBundle,
} from "./frozen_v1_0_openapi_grpc_typed_client_sdks_adapter";
import type {
  SdkContractCreateInput,
  SdkContractPatchInput,
  SdkGenerateRequestInput,
} from "./frozen_v1_0_openapi_grpc_typed_client_sdks_schema";

export const F16_FEATURE_ID = "R36-F16" as const;
export const F16_EVENT_TYPE =
  "com.atelier.r36.frozen_v1_0_openapi_grpc_typed_client_sdks.v1" as const;

export class FrozenOpenApiGrpcSdkService {
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    breaker?: TenantCircuitBreaker,
  ) {
    this.breaker = breaker ?? new TenantCircuitBreaker();
  }

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: SdkContractCreateInput;
  }): {
    row: FeatureStateRow;
    bundle: GeneratedSdkBundle | null;
    deduplicated: boolean;
    degraded: boolean;
    event: CloudEventEnvelope;
    latencyMs: number;
  } {
    const started = performance.now();
    const degraded =
      Boolean(params.input.simulateDegraded) ||
      this.breaker.isOpen(params.tenantId);

    const bundle = degraded
      ? null
      : compileFrozenSdkBundle({
          serviceName: params.input.serviceName,
          contractVersion: params.input.contractVersion,
          targetLanguages: params.input.targetLanguages,
          endpoints: params.input.endpoints,
          grantedScopes: params.input.grantedScopes,
        });

    const status = degraded
      ? "degraded_fallback"
      : params.input.freezeContract
        ? "frozen"
        : "draft";

    const created = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload: {
        contract: F16_CONTRACT,
        serviceName: params.input.serviceName,
        contractVersion: params.input.contractVersion,
        grantedScopes: params.input.grantedScopes,
        freezeSha256: bundle?.freezeSha256 ?? null,
        endpointCount: params.input.endpoints.length,
        targetLanguages: params.input.targetLanguages,
        openApiSpec: bundle?.openApiSpec ?? null,
        artifacts: bundle?.artifacts ?? {},
        createdBy: params.actorId,
      },
    });

    const latencyMs = Number(
      Math.max(0, performance.now() - started).toFixed(3),
    );
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F16_FEATURE_ID,
      operation: created.deduplicated ? "create_deduplicated" : "create",
      units: params.input.endpoints.length,
      latencyMs: Math.round(latencyMs),
      statusCode: created.deduplicated ? 200 : 201,
    });

    const event = buildCloudEvent({
      type: F16_EVENT_TYPE,
      source: `/website-builder/${F16_FEATURE_ID}`,
      subject: created.row.id,
      data: {
        tenantId: params.tenantId,
        id: created.row.id,
        status: created.row.status,
        freezeSha256: bundle?.freezeSha256 ?? null,
      },
    });

    return {
      row: created.row,
      bundle,
      deduplicated: created.deduplicated,
      degraded,
      event,
      latencyMs,
    };
  }

  generateSdk(params: {
    tenantId: string;
    actorId: string;
    input: SdkGenerateRequestInput;
  }): {
    bundle: GeneratedSdkBundle;
    latencyMs: number;
  } {
    const started = performance.now();
    const bundle = compileFrozenSdkBundle({
      serviceName: params.input.serviceName,
      contractVersion: params.input.contractVersion,
      targetLanguages: [params.input.targetLanguage],
      endpoints: params.input.endpoints,
      grantedScopes: params.input.grantedScopes,
    });
    const latencyMs = Number(
      Math.max(0, performance.now() - started).toFixed(3),
    );
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F16_FEATURE_ID,
      operation: "generate_sdk",
      units: params.input.endpoints.length,
      latencyMs: Math.round(latencyMs),
      statusCode: 200,
    });
    return { bundle, latencyMs };
  }

  list(tenantId: string): FeatureStateRow[] {
    return this.repo.listByTenant(tenantId);
  }

  getById(tenantId: string, id: string): FeatureStateRow | null {
    return this.repo.findById(tenantId, id);
  }

  findOwnerTenantById(id: string): string | null {
    return this.repo.findOwnerTenantById(id);
  }

  update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: SdkContractPatchInput;
  }): FeatureStateRow | null {
    const existing = this.repo.findById(params.tenantId, params.id);
    if (!existing) return null;
    const prev = JSON.parse(existing.payloadJson) as Record<string, unknown>;
    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: params.input.expectedVersion,
      status: params.input.status ?? existing.status,
      payload: {
        ...prev,
        ...(params.input.grantedScopes
          ? { grantedScopes: params.input.grantedScopes }
          : {}),
        updatedBy: params.actorId,
      },
    });
    if (updated) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F16_FEATURE_ID,
        operation: "update",
        units: 1,
        latencyMs: 1,
        statusCode: 200,
      });
    }
    return updated;
  }

  softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
  }): boolean {
    const ok = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    if (ok) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F16_FEATURE_ID,
        operation: "delete",
        units: 1,
        latencyMs: 1,
        statusCode: 200,
      });
    }
    return ok;
  }

  streamSse(tenantId: string, id: string): string | null {
    const row = this.repo.findById(tenantId, id);
    if (!row) return null;
    return formatSseStream([
      {
        id: `${row.id}:v${row.version}`,
        event: F16_EVENT_TYPE,
        data: {
          id: row.id,
          status: row.status,
          version: row.version,
          auditChecksum: row.auditChecksum,
        },
      },
    ]);
  }
}
