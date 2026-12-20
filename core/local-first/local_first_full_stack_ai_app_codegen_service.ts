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
  validateDagKahn,
} from "../../src/server/prod/runtime_primitives";
import {
  DefaultLocalFirstCodegenAdapter,
  type LocalFirstCodegenAdapter,
} from "./local_first_full_stack_ai_app_codegen_adapter";
import type {
  LocalFirstCodegenCreateInput,
  LocalFirstCodegenPatchInput,
} from "./local_first_full_stack_ai_app_codegen_schema";

export const F01_EVENT_TYPE =
  "com.atelier.r36.local_first_full_stack_ai_app_codegen.v1";

export class LocalFirstFullStackAiAppCodegenService {
  private readonly adapter: LocalFirstCodegenAdapter;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    adapter?: LocalFirstCodegenAdapter,
    breaker?: TenantCircuitBreaker,
  ) {
    this.adapter = adapter ?? new DefaultLocalFirstCodegenAdapter();
    this.breaker = breaker ?? new TenantCircuitBreaker();
  }

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: LocalFirstCodegenCreateInput;
  }): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
    degraded: boolean;
    latencyMs: number;
  } {
    const start = Date.now();
    // Validate DAG up front so cycles always fail-closed with 400
    const dagCheck = validateDagKahn(params.input.tasks);
    if (!dagCheck.valid) {
      throw new Error(`DAG_CYCLE_DETECTED: ${dagCheck.cycleNodes.join(", ")}`);
    }

    let degraded = false;
    let status = "compiled";
    let artifact: Record<string, unknown>;

    if (this.breaker.isOpen(params.tenantId)) {
      degraded = true;
      status = "degraded_fallback";
      artifact = {
        executionOrder: dagCheck.order,
        generatedFiles: [],
        deterministicFallback: true,
        reason: "CIRCUIT_BREAKER_OPEN",
        pipelineDigest: sha256Checksum({ fallback: dagCheck.order }),
      };
    } else {
      try {
        const compiled = this.adapter.compile(params.input);
        this.breaker.recordSuccess(params.tenantId);
        artifact = { ...compiled };
      } catch {
        this.breaker.recordFailure(params.tenantId);
        degraded = true;
        status = "degraded_fallback";
        artifact = {
          executionOrder: dagCheck.order,
          generatedFiles: [],
          deterministicFallback: true,
          reason: "OWN13_PROVIDER_UNAVAILABLE",
          pipelineDigest: sha256Checksum({
            fallback: dagCheck.order,
            appName: params.input.appName,
          }),
        };
      }
    }

    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload: {
        appName: params.input.appName,
        framework: params.input.framework,
        designTokensVersion: params.input.designTokensVersion,
        tasks: params.input.tasks,
        artifact,
      },
    });

    const latencyMs = Math.max(1, Date.now() - start);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: "R36-F01",
      operation: deduplicated ? "create_deduplicated" : "create",
      units: params.input.tasks.length,
      latencyMs,
      statusCode: deduplicated ? 200 : 201,
    });

    const event = buildCloudEvent({
      type: F01_EVENT_TYPE,
      source: "/api/v2/website_builder/local-first-full-stack-ai-app-codegen",
      subject: row.id,
      data: {
        id: row.id,
        tenantId: row.tenantId,
        status: row.status,
        version: row.version,
        auditChecksum: row.auditChecksum,
        degraded,
      },
    });

    return { row, deduplicated, event, degraded, latencyMs };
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
    input: LocalFirstCodegenPatchInput;
  }): FeatureStateRow | null {
    const start = Date.now();
    if (params.input.tasks) {
      const dag = validateDagKahn(params.input.tasks);
      if (!dag.valid) {
        throw new Error(`DAG_CYCLE_DETECTED: ${dag.cycleNodes.join(", ")}`);
      }
    }
    const existing = this.repo.findById(params.tenantId, params.id);
    if (!existing) return null;
    const prevPayload = JSON.parse(existing.payloadJson) as Record<
      string,
      unknown
    >;
    const nextPayload = {
      ...prevPayload,
      ...(params.input.prompt ? { prompt: params.input.prompt } : {}),
      ...(params.input.tasks ? { tasks: params.input.tasks } : {}),
    };
    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: params.input.expectedVersion,
      status: params.input.status,
      payload: nextPayload,
    });
    if (updated) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: "R36-F01",
        operation: "update",
        units: 1,
        latencyMs: Math.max(1, Date.now() - start),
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
    const start = Date.now();
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    if (deleted) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: "R36-F01",
        operation: "delete",
        units: 1,
        latencyMs: Math.max(1, Date.now() - start),
        statusCode: 200,
      });
    }
    return deleted;
  }

  streamSse(tenantId: string, id: string): string | null {
    const row = this.repo.findById(tenantId, id);
    if (!row) return null;
    return formatSseStream([
      {
        id: `${row.id}:1`,
        event: "checkpoint",
        data: {
          id: row.id,
          status: row.status,
          version: row.version,
          auditChecksum: row.auditChecksum,
        },
      },
      {
        id: `${row.id}:2`,
        event: "complete",
        data: { id: row.id, done: true },
      },
    ]);
  }
}
