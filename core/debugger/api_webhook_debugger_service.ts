import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderApiWebhookDebuggerF51 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleTraceEventRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  toFeatureRecord,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
  type TraceEventRow,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import { scrubAndAnalyzeTrace } from "./api_webhook_debugger_adapter";
import {
  CreateDebuggerSchema,
  IngestTraceSchema,
  UpdateDebuggerSchema,
  type CreateDebuggerInput,
  type DebuggerPayload,
  type IngestTraceInput,
  type UpdateDebuggerInput,
} from "./api_webhook_debugger_schema";

export { OptimisticLockError };

export class DebuggerNotFoundError extends Error {
  readonly code = "DEBUGGER_NOT_FOUND";
  constructor(id: string) {
    super(`API/Webhook debugger '${id}' was not found for this tenant.`);
    this.name = "DebuggerNotFoundError";
  }
}

export interface IngestTraceResult {
  trace: TraceEventRow;
  maskedHeaders: Record<string, string>;
  maskedPayload: string;
  secretsMasked: number;
  autofixSuggestion: string | null;
  latencyMs: number;
  sloMet: boolean;
}

export class ApiWebhookDebuggerService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly traces: DrizzleTraceEventRepository;
  private readonly usage: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderApiWebhookDebuggerF51 as unknown as FeatureStateTable,
    );
    this.traces = new DrizzleTraceEventRepository(db);
    this.usage = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createDebugger(
    tenantId: string,
    actorId: string,
    rawInput: CreateDebuggerInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<DebuggerPayload>; replayed: boolean } {
    const parsed = CreateDebuggerSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f51_${crypto.randomUUID()}`;
    const payload: DebuggerPayload = {
      name: parsed.name,
      runtimeTarget: parsed.runtimeTarget,
      ringBufferSize: parsed.ringBufferSize,
      inspectSloMs: parsed.inspectSloMs,
      enableR38Autofix: parsed.enableR38Autofix,
      enableR07TelemetryHook: parsed.enableR07TelemetryHook,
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
      this.usage.record({
        tenantId,
        actorId,
        featureId: "R36-F51",
        operation: "create_debugger",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }

    return {
      record: toFeatureRecord<DebuggerPayload>(row),
      replayed: deduplicated,
    };
  }

  getDebugger(
    tenantId: string,
    id: string,
  ): FeatureRecord<DebuggerPayload> | null {
    const row = this.repo.findById(tenantId, id);
    return row ? toFeatureRecord<DebuggerPayload>(row) : null;
  }

  listDebuggers(tenantId: string): FeatureRecord<DebuggerPayload>[] {
    return this.repo
      .listByTenant(tenantId)
      .map((row) => toFeatureRecord<DebuggerPayload>(row));
  }

  updateDebugger(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateDebuggerInput,
  ): FeatureRecord<DebuggerPayload> {
    const parsed = UpdateDebuggerSchema.parse(rawInput);
    const current = this.getDebugger(tenantId, id);
    if (!current) {
      throw new DebuggerNotFoundError(id);
    }

    const t0 = performance.now();
    const updatedPayload: DebuggerPayload = {
      ...current.payload,
      name: parsed.name ?? current.payload.name,
      ringBufferSize: parsed.ringBufferSize ?? current.payload.ringBufferSize,
      enableR38Autofix:
        parsed.enableR38Autofix ?? current.payload.enableR38Autofix,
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
      throw new DebuggerNotFoundError(id);
    }

    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F51",
      operation: "update_debugger",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return toFeatureRecord<DebuggerPayload>(updated);
  }

  softDeleteDebugger(tenantId: string, actorId: string, id: string): void {
    const t0 = performance.now();
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });
    if (!deleted) {
      throw new DebuggerNotFoundError(id);
    }
    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F51",
      operation: "delete_debugger",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });
  }

  ingestTrace(
    tenantId: string,
    actorId: string,
    rawInput: IngestTraceInput,
  ): IngestTraceResult {
    const parsed = IngestTraceSchema.parse(rawInput);
    const dbg = this.getDebugger(tenantId, parsed.debuggerId);
    if (!dbg) {
      throw new DebuggerNotFoundError(parsed.debuggerId);
    }

    const t0 = performance.now();
    const analyzed = scrubAndAnalyzeTrace({
      method: parsed.method,
      routePath: parsed.routePath,
      statusCode: parsed.statusCode,
      headers: parsed.headers,
      payloadText: parsed.payloadText,
      errorMessage: parsed.errorMessage,
      enableR38Autofix: dbg.payload.enableR38Autofix,
    });
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    const sloMet = latencyMs <= dbg.payload.inspectSloMs;
    this.breaker.recordSuccess(tenantId);

    const trace = this.traces.append({
      tenantId,
      debuggerId: dbg.id,
      method: parsed.method,
      routePath: parsed.routePath,
      statusCode: parsed.statusCode,
      secretsMasked: analyzed.secretsMasked,
      autofixSuggested: analyzed.autofixSuggestion !== null,
      latencyMs,
      traceSha256: analyzed.traceSha256,
      nowMs: this.nowMs(),
    });

    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F51",
      operation: "ingest_trace",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return {
      trace,
      maskedHeaders: analyzed.maskedHeaders,
      maskedPayload: analyzed.maskedPayload,
      secretsMasked: analyzed.secretsMasked,
      autofixSuggestion: analyzed.autofixSuggestion,
      latencyMs,
      sloMet,
    };
  }

  listTraces(
    tenantId: string,
    debuggerId: string,
    limit?: number,
  ): TraceEventRow[] {
    const dbg = this.getDebugger(tenantId, debuggerId);
    const maxCap = dbg ? dbg.payload.ringBufferSize : 200;
    return this.traces.listByDebugger(
      tenantId,
      debuggerId,
      Math.min(limit ?? maxCap, maxCap),
    );
  }
}
