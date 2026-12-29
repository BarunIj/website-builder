import { PreviewPolicy } from "./preview_policy";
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
  DefaultLiveSandboxAdapter,
  type LiveSandboxAdapter,
} from "./live_sandboxed_preview_hot_reload_adapter";
import type {
  LiveSandboxCreateInput,
  LiveSandboxPatchInput,
} from "./live_sandboxed_preview_hot_reload_schema";

export const F05_EVENT_TYPE =
  "com.atelier.r36.live_sandboxed_preview_hot_reload.v1";

export class LiveSandboxedPreviewHotReloadService {
  private readonly adapter: LiveSandboxAdapter;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    adapter?: LiveSandboxAdapter,
    breaker?: TenantCircuitBreaker,
    private readonly policy = new PreviewPolicy(),
  ) {
    this.adapter = adapter ?? new DefaultLiveSandboxAdapter();
    this.breaker = breaker ?? new TenantCircuitBreaker();
  }

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: LiveSandboxCreateInput;
  }): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
    degraded: boolean;
    latencyMs: number;
  } {
    const start = Date.now();
    const dag = validateDagKahn(params.input.rules);
    if (!dag.valid) {
      throw new Error(
        `POLICY_DAG_CYCLE_DETECTED: ${dag.cycleNodes.join(", ")}`,
      );
    }

    const latestRows = this.repo.listByTenant(params.tenantId, 1);
    const prevChainHead =
      latestRows[0]?.auditChecksum ??
      sha256Checksum(`genesis:${params.tenantId}`);

    let degraded = false;
    let status = "planned";
    let evaluation: Record<string, unknown>;

    if (this.breaker.isOpen(params.tenantId)) {
      degraded = true;
      status = "degraded_fallback";
      evaluation = {
        allowed: false,
        evaluationOrder: dag.order,
        deniedRuleIds: ["CIRCUIT_BREAKER_FAIL_CLOSED"],
        auditChainHead: sha256Checksum({ prevChainHead, degraded: true }),
        deterministicFallback: true,
      };
    } else {
      try {
        const evaluated = this.adapter.evaluateAndBoot(
          params.input,
          prevChainHead,
        );
        this.breaker.recordSuccess(params.tenantId);
        status = evaluated.allowed ? "planned" : "policy_denied";
        evaluation = { ...evaluated };
      } catch {
        this.breaker.recordFailure(params.tenantId);
        degraded = true;
        status = "degraded_fallback";
        evaluation = {
          allowed: false,
          evaluationOrder: dag.order,
          deniedRuleIds: ["OWN13_SANDBOX_FAIL_CLOSED"],
          auditChainHead: sha256Checksum({ prevChainHead, fallback: true }),
          deterministicFallback: true,
        };
      }
    }

    const id = this.policy.newID();
    const { row, deduplicated } = this.repo.create({
      id,
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload: this.policy.issue(
        {
          id,
          tenantId: params.tenantId,
          idempotencyKey: params.idempotencyKey,
          version: 1,
          status,
        },
        {
          rules: params.input.rules,
          appId: params.input.appId,
          previewPort: params.input.previewPort,
          hotReloadHash: params.input.hotReloadHash,
          cspPolicy: params.input.cspPolicy,
          evaluation,
        },
      ),
    });

    const latencyMs = Math.max(1, Date.now() - start);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: "R36-F05",
      operation: deduplicated ? "create_deduplicated" : "create",
      units: params.input.rules.length,
      latencyMs,
      statusCode: deduplicated ? 200 : 201,
    });

    const event = buildCloudEvent({
      type: F05_EVENT_TYPE,
      source: "/api/v2/website_builder/live-sandboxed-preview-hot-reload",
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
    input: LiveSandboxPatchInput;
  }): FeatureStateRow | null {
    const start = Date.now();
    const existing = this.repo.findById(params.tenantId, params.id);
    if (!existing) return null;
    if (!this.policy.verify(existing))
      throw new Error("Preview policy signature invalid");
    const prev = JSON.parse(existing.payloadJson) as Record<string, unknown>;
    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: params.input.expectedVersion,
      status: params.input.status,
      payload: this.policy.issue(
        {
          ...existing,
          status: params.input.status ?? existing.status,
          version: existing.version + 1,
        },
        {
          ...prev,
          ...(params.input.hotReloadHash
            ? { hotReloadHash: params.input.hotReloadHash }
            : {}),
          ...(params.input.cspPolicy
            ? { cspPolicy: params.input.cspPolicy }
            : {}),
        },
        existing.auditChecksum,
      ),
    });
    if (updated) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: "R36-F05",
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
        featureId: "R36-F05",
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
        event: "sandbox_verified",
        data: {
          id: row.id,
          status: row.status,
          version: row.version,
          auditChecksum: row.auditChecksum,
        },
      },
      {
        id: `${row.id}:2`,
        event: "hot_reload_ready",
        data: { id: row.id, ready: true },
      },
    ]);
  }
}
