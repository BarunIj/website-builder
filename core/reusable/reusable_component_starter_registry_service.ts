import {
  type DrizzleFeatureStateRepository,
  type DrizzleUsageLedgerRepository,
  type FeatureStateRow,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  sha256Checksum,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  assertSandboxPolicy,
  computeAbiLensChecksum,
  DefaultReusableRegistryAdapter,
  executeInIsolate,
  isAbiV1ComponentNode,
  isAbiV2ComponentNode,
  isSandboxPolicyViolationError,
  type ReusableRegistryAdapter,
  translateAbiV1ToV2,
  translateAbiV2ToV1,
} from "./reusable_component_starter_registry_adapter";
import type {
  IsolateExecutionResult,
  ReusableRegistryAbiVersion,
  ReusableRegistryCapability,
  ReusableRegistryCreateInput,
  ReusableRegistryManifestPayload,
  ReusableRegistryPatchInput,
} from "./reusable_component_starter_registry_schema";

export const F08_EVENT_TYPE =
  "com.atelier.r36.reusable_component_starter_registry.v1";

const FEATURE_ID = "R36-F08";
const EVENT_SOURCE = "/core/reusable/reusable_component_starter_registry";

export class ReusableComponentStarterRegistryService {
  private readonly adapter: ReusableRegistryAdapter;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    adapter?: ReusableRegistryAdapter,
    breaker?: TenantCircuitBreaker,
  ) {
    this.adapter = adapter ?? new DefaultReusableRegistryAdapter();
    this.breaker = breaker ?? new TenantCircuitBreaker();
  }

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: ReusableRegistryCreateInput;
  }): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
    degraded: boolean;
    latencyMs: number;
  } {
    const startedAt = Date.now();

    try {
      assertSandboxPolicy(params.input.bundleSource);
    } catch (error) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: FEATURE_ID,
        operation: "create_sandbox_rejected",
        units: 1,
        latencyMs,
        statusCode: 400,
      });
      throw error;
    }

    const existing = this.repo.findByIdempotencyKey(
      params.tenantId,
      params.idempotencyKey,
    );
    if (existing) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const degraded = existing.status === "degraded_fallback";
      const event = buildCloudEvent({
        type: F08_EVENT_TYPE,
        source: EVENT_SOURCE,
        subject: existing.id,
        data: {
          tenantId: params.tenantId,
          actorId: params.actorId,
          id: existing.id,
          status: existing.status,
          version: existing.version,
          deduplicated: true,
          degraded,
          auditChecksum: existing.auditChecksum,
        },
      });
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: FEATURE_ID,
        operation: "create_deduplicated",
        units: 0,
        latencyMs,
        statusCode: 200,
      });
      return {
        row: existing,
        deduplicated: true,
        event,
        degraded,
        latencyMs,
      };
    }

    let status: "published" | "degraded_fallback" = "published";
    let degraded = false;
    let payload: ReusableRegistryManifestPayload;

    if (this.breaker.isOpen(params.tenantId)) {
      degraded = true;
      status = "degraded_fallback";
      payload = this.buildDeterministicFallbackPayload(
        params.input,
        "TENANT_CIRCUIT_BREAKER_OPEN",
      );
    } else {
      try {
        const compiled = this.adapter.validateAndCompile(params.input);
        this.breaker.recordSuccess(params.tenantId);
        payload = {
          ...compiled,
          sandboxValidated: true,
          degradedFallback: false,
        };
      } catch (error) {
        if (isSandboxPolicyViolationError(error)) {
          const latencyMs = Math.max(0, Date.now() - startedAt);
          this.usageLedger.record({
            tenantId: params.tenantId,
            actorId: params.actorId,
            featureId: FEATURE_ID,
            operation: "create_sandbox_rejected",
            units: 1,
            latencyMs,
            statusCode: 400,
          });
          throw error;
        }
        this.breaker.recordFailure(params.tenantId);
        degraded = true;
        status = "degraded_fallback";
        const reason =
          error instanceof Error
            ? error.message
            : "OWN13_REGISTRY_ISOLATE_UNAVAILABLE";
        payload = this.buildDeterministicFallbackPayload(params.input, reason);
      }
    }

    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload,
    });

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const event = buildCloudEvent({
      type: F08_EVENT_TYPE,
      source: EVENT_SOURCE,
      subject: row.id,
      data: {
        tenantId: params.tenantId,
        actorId: params.actorId,
        id: row.id,
        status: row.status,
        version: row.version,
        deduplicated,
        degraded,
        auditChecksum: row.auditChecksum,
      },
    });

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: FEATURE_ID,
      operation: degraded ? "create_degraded_fallback" : "create",
      units: 1,
      latencyMs,
      statusCode: degraded ? 202 : 201,
    });

    return {
      row,
      deduplicated,
      event,
      degraded,
      latencyMs,
    };
  }

  list(tenantId: string): FeatureStateRow[] {
    const startedAt = Date.now();
    const rows = this.repo.listByTenant(tenantId);
    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: FEATURE_ID,
      operation: "list",
      units: Math.max(1, rows.length),
      latencyMs,
      statusCode: 200,
    });
    return rows;
  }

  getById(tenantId: string, id: string): FeatureStateRow | null {
    const startedAt = Date.now();
    const row = this.repo.findById(tenantId, id);
    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: FEATURE_ID,
      operation: "getById",
      units: 1,
      latencyMs,
      statusCode: row ? 200 : 404,
    });
    return row;
  }

  findOwnerTenantById(id: string): string | null {
    return this.repo.findOwnerTenantById(id);
  }

  update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: ReusableRegistryPatchInput;
  }): FeatureStateRow | null {
    const startedAt = Date.now();
    const existing = this.repo.findById(params.tenantId, params.id);
    if (!existing) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: FEATURE_ID,
        operation: "update",
        units: 1,
        latencyMs,
        statusCode: 404,
      });
      return null;
    }

    const currentPayload = JSON.parse(
      existing.payloadJson,
    ) as ReusableRegistryManifestPayload;

    const nextCpuQuotaMs = params.input.cpuQuotaMs ?? currentPayload.cpuQuotaMs;
    const nextMemoryQuotaMb =
      params.input.memoryQuotaMb ?? currentPayload.memoryQuotaMb;
    const nextAbiLensChecksum = computeAbiLensChecksum({
      packageName: currentPayload.packageName,
      semver: currentPayload.semver,
      abiVersion: currentPayload.abiVersion,
      capabilities: currentPayload.capabilities,
      cpuQuotaMs: nextCpuQuotaMs,
      memoryQuotaMb: nextMemoryQuotaMb,
    });
    const nextManifestChecksum = sha256Checksum({
      packageName: currentPayload.packageName,
      semver: currentPayload.semver,
      abiVersion: currentPayload.abiVersion,
      capabilities: currentPayload.capabilities,
      cpuQuotaMs: nextCpuQuotaMs,
      memoryQuotaMb: nextMemoryQuotaMb,
      bundleByteLength: currentPayload.bundleByteLength,
      bundleIntegrityDigest: currentPayload.bundleIntegrityDigest,
      abiLensChecksum: nextAbiLensChecksum,
    });

    const nextPayload: ReusableRegistryManifestPayload = {
      ...currentPayload,
      cpuQuotaMs: nextCpuQuotaMs,
      memoryQuotaMb: nextMemoryQuotaMb,
      abiLensChecksum: nextAbiLensChecksum,
      manifestChecksum: nextManifestChecksum,
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: params.input.expectedVersion,
      status: params.input.status,
      payload: nextPayload,
    });

    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: FEATURE_ID,
      operation: "update",
      units: 1,
      latencyMs,
      statusCode: updated ? 200 : 404,
    });

    return updated;
  }

  softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
  }): boolean {
    const startedAt = Date.now();
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: FEATURE_ID,
      operation: "softDelete",
      units: 1,
      latencyMs,
      statusCode: deleted ? 200 : 404,
    });
    return deleted;
  }

  executePlugin(params: {
    tenantId: string;
    actorId: string;
    id: string;
    props?: Record<string, unknown>;
    targetAbi?: ReusableRegistryAbiVersion;
  }): IsolateExecutionResult | null {
    const startedAt = Date.now();
    const row = this.repo.findById(params.tenantId, params.id);
    if (!row) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: FEATURE_ID,
        operation: "executePlugin",
        units: 1,
        latencyMs,
        statusCode: 404,
      });
      return null;
    }

    const payload = JSON.parse(
      row.payloadJson,
    ) as ReusableRegistryManifestPayload;

    const result = executeInIsolate({
      bundleSource: payload.bundleSource ?? "",
      capabilities: payload.capabilities,
      cpuQuotaMs: payload.cpuQuotaMs,
      abiVersion: payload.abiVersion,
      props: params.props,
    });

    let finalResult: IsolateExecutionResult = result;

    if (
      !result.crashed &&
      params.targetAbi !== undefined &&
      params.targetAbi !== payload.abiVersion
    ) {
      if (
        payload.abiVersion === "v1" &&
        params.targetAbi === "v2" &&
        isAbiV1ComponentNode(result.output)
      ) {
        const abiTranslation = translateAbiV1ToV2(result.output);
        finalResult = {
          ...result,
          abiVersion: "v2",
          translatedOutput: abiTranslation.translated,
          abiTranslation,
        };
      } else if (
        payload.abiVersion === "v2" &&
        params.targetAbi === "v1" &&
        isAbiV2ComponentNode(result.output)
      ) {
        const abiTranslation = translateAbiV2ToV1(result.output);
        finalResult = {
          ...result,
          abiVersion: "v1",
          translatedOutput: abiTranslation.translated,
          abiTranslation,
        };
      }
    }

    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: FEATURE_ID,
      operation: finalResult.crashed
        ? "executePlugin_crashed"
        : "executePlugin",
      units: 1,
      latencyMs,
      statusCode: finalResult.crashed ? 500 : 200,
    });

    return finalResult;
  }

  streamSse(tenantId: string, id: string): string | null {
    const startedAt = Date.now();
    const row = this.repo.findById(tenantId, id);
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (!row) {
      this.usageLedger.record({
        tenantId,
        actorId: "system",
        featureId: FEATURE_ID,
        operation: "streamSse",
        units: 1,
        latencyMs,
        statusCode: 404,
      });
      return null;
    }

    const payload = JSON.parse(
      row.payloadJson,
    ) as ReusableRegistryManifestPayload;
    const event = buildCloudEvent({
      type: F08_EVENT_TYPE,
      source: EVENT_SOURCE,
      subject: row.id,
      data: {
        tenantId: row.tenantId,
        id: row.id,
        status: row.status,
        version: row.version,
        auditChecksum: row.auditChecksum,
        packageName: payload.packageName,
        semver: payload.semver,
        abiVersion: payload.abiVersion,
        bundleIntegrityDigest: payload.bundleIntegrityDigest,
        abiLensChecksum: payload.abiLensChecksum,
      },
    });

    const stream = formatSseStream([
      {
        event: F08_EVENT_TYPE,
        id: row.auditChecksum,
        data: event,
      },
      {
        event: "reusable_registry.snapshot",
        id: `${row.id}:v${row.version}`,
        data: {
          id: row.id,
          tenantId: row.tenantId,
          status: row.status,
          version: row.version,
          auditChecksum: row.auditChecksum,
          payload,
        },
      },
    ]);

    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: FEATURE_ID,
      operation: "streamSse",
      units: 1,
      latencyMs,
      statusCode: 200,
    });

    return stream;
  }

  private buildDeterministicFallbackPayload(
    input: ReusableRegistryCreateInput,
    reason: string,
  ): ReusableRegistryManifestPayload {
    const capabilities = Array.from(
      new Set(input.capabilities),
    ).sort() as ReusableRegistryCapability[];
    const bundleByteLength = Buffer.byteLength(input.bundleSource, "utf8");
    const bundleIntegrityDigest = sha256Checksum(input.bundleSource);
    const abiLensChecksum = computeAbiLensChecksum({
      packageName: input.packageName,
      semver: input.semver,
      abiVersion: input.abiVersion,
      capabilities,
      cpuQuotaMs: input.cpuQuotaMs,
      memoryQuotaMb: input.memoryQuotaMb,
    });
    const manifestChecksum = sha256Checksum({
      fallbackPolicy: "[SES-2]",
      packageName: input.packageName,
      semver: input.semver,
      abiVersion: input.abiVersion,
      capabilities,
      cpuQuotaMs: input.cpuQuotaMs,
      memoryQuotaMb: input.memoryQuotaMb,
      bundleByteLength,
      bundleIntegrityDigest,
      abiLensChecksum,
    });

    return {
      packageName: input.packageName,
      semver: input.semver,
      abiVersion: input.abiVersion,
      capabilities,
      cpuQuotaMs: input.cpuQuotaMs,
      memoryQuotaMb: input.memoryQuotaMb,
      bundleSource: input.bundleSource,
      bundleByteLength,
      bundleIntegrityDigest,
      abiLensChecksum,
      manifestChecksum,
      sandboxValidated: true,
      degradedFallback: true,
      fallbackPolicy: "[SES-2]",
      fallbackReason: reason,
    };
  }
}
