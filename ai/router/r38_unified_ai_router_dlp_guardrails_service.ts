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
  DefaultR38AiRouterDlpAdapter,
  type DlpFindingSummary,
  estimateTokens,
  extractEffectivePrompt,
  type ModelSelectionResult,
  type R38AiRouterDlpAdapter,
  sanitizeChatMessages,
  scanAndSanitizePrompt,
} from "./r38_unified_ai_router_dlp_guardrails_adapter";
import {
  OPEN_AI_ROUTER_CONTRACT,
  type OpenAiChatCompletionEnvelope,
  type OpenAiChatCompletionUsage,
  type OpenAiChatMessage,
  type OpenAiFinishReason,
  type R38AiRouterDlpCreateInput,
  type R38AiRouterDlpCreateParsed,
  R38AiRouterDlpCreateSchema,
  type R38AiRouterDlpMode,
  type R38AiRouterDlpPatchInput,
  R38AiRouterDlpPatchSchema,
  type R38AiRouterDlpStatus,
  type R38AiRouterDlpTaskType,
  type R38DlpAction,
} from "./r38_unified_ai_router_dlp_guardrails_schema";

export { OPEN_AI_ROUTER_CONTRACT, type OpenAiChatCompletionEnvelope };

export const F10_EVENT_TYPE =
  "com.atelier.r36.r38_unified_ai_router_dlp_guardrails.v1";

const F10_FEATURE_ID = "R36-F10";
const F10_EVENT_SOURCE = "/ai/router/r38-unified-ai-router-dlp-guardrails";

interface PersistedRouterDlpPayload {
  contract: typeof OPEN_AI_ROUTER_CONTRACT;
  taskType: R38AiRouterDlpTaskType;
  requestedModel: string;
  dlpMode: R38AiRouterDlpMode;
  dlpAction: R38DlpAction;
  status: R38AiRouterDlpStatus;
  blocked: boolean;
  degraded: boolean;
  fallbackCode: "SES-2" | null;
  fallbackReason: string | null;
  findingsCount: number;
  findings: DlpFindingSummary[];
  sanitizedPrompt: string;
  sanitizedMessages: OpenAiChatMessage[] | null;
  promptChecksum: string;
  sanitizedPromptChecksum: string;
  routing: ModelSelectionResult | null;
  responsePreview: string | null;
  usage: OpenAiChatCompletionUsage;
  overheadMs: number;
  executionChecksum: string;
}

function parsePersistedPayload(
  payloadJson: string,
): Partial<PersistedRouterDlpPayload> {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed as Partial<PersistedRouterDlpPayload>;
    }
    return {};
  } catch {
    return {};
  }
}

export class R38UnifiedAiRouterDlpGuardrailsService {
  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    private readonly adapter: R38AiRouterDlpAdapter = new DefaultR38AiRouterDlpAdapter(),
    private readonly breaker: TenantCircuitBreaker = new TenantCircuitBreaker(),
  ) {}

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: R38AiRouterDlpCreateInput;
  }): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
    degraded: boolean;
    latencyMs: number;
  } {
    const startMs = Date.now();
    const parsedInput = R38AiRouterDlpCreateSchema.parse(params.input);

    const existing = this.repo.findByIdempotencyKey(
      params.tenantId,
      params.idempotencyKey,
    );
    if (existing) {
      const latencyMs = Math.max(0, Date.now() - startMs);
      const degraded = existing.status === "degraded_fallback";
      const event = buildCloudEvent({
        type: F10_EVENT_TYPE,
        source: F10_EVENT_SOURCE,
        subject: existing.id,
        data: {
          tenantId: params.tenantId,
          actorId: params.actorId,
          rowId: existing.id,
          status: existing.status,
          degraded,
          deduplicated: true,
          auditChecksum: existing.auditChecksum,
        },
      });
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F10_FEATURE_ID,
        operation: "create_deduplicated",
        units: 1,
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

    let payload: PersistedRouterDlpPayload;
    let status: R38AiRouterDlpStatus;
    let degraded = false;

    if (this.breaker.isOpen(params.tenantId)) {
      degraded = true;
      status = "degraded_fallback";
      payload = this.buildDegradedFallbackPayload(
        parsedInput,
        "CIRCUIT_BREAKER_OPEN",
      );
    } else {
      try {
        const result = this.adapter.route(parsedInput);
        this.breaker.recordSuccess(params.tenantId);
        status = result.status;
        payload = {
          contract: OPEN_AI_ROUTER_CONTRACT,
          taskType: result.taskType,
          requestedModel: result.requestedModel,
          dlpMode: result.dlpMode,
          dlpAction: result.dlpAction,
          status: result.status,
          blocked: result.blocked,
          degraded: false,
          fallbackCode: null,
          fallbackReason: null,
          findingsCount: result.findingsCount,
          findings: result.findings,
          sanitizedPrompt: result.sanitizedPrompt,
          sanitizedMessages: result.sanitizedMessages,
          promptChecksum: result.promptChecksum,
          sanitizedPromptChecksum: result.sanitizedPromptChecksum,
          routing: result.routing,
          responsePreview: result.responsePreview,
          usage: result.usage,
          overheadMs: result.overheadMs,
          executionChecksum: result.executionChecksum,
        };
      } catch (err: unknown) {
        this.breaker.recordFailure(params.tenantId);
        degraded = true;
        status = "degraded_fallback";
        const reason =
          err instanceof Error && err.message.length > 0
            ? err.message
            : "OWN04_AI_ROUTER_UNAVAILABLE";
        payload = this.buildDegradedFallbackPayload(parsedInput, reason);
      }
    }

    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload,
    });

    const latencyMs = Math.max(0, Date.now() - startMs);
    const statusCode = deduplicated
      ? 200
      : status === "dlp_blocked"
        ? 422
        : degraded
          ? 503
          : 201;

    const event = buildCloudEvent({
      type: F10_EVENT_TYPE,
      source: F10_EVENT_SOURCE,
      subject: row.id,
      data: {
        tenantId: params.tenantId,
        actorId: params.actorId,
        rowId: row.id,
        status: row.status,
        degraded,
        deduplicated,
        auditChecksum: row.auditChecksum,
      },
    });

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F10_FEATURE_ID,
      operation: degraded ? "create_degraded_fallback" : "create",
      units: 1,
      latencyMs,
      statusCode,
    });

    return {
      row,
      deduplicated,
      event,
      degraded,
      latencyMs,
    };
  }

  /**
   * Executes DLP scanning, Pareto-optimal model routing, and SQLite persistence,
   * returning an OpenAI-compatible contracts.ai.router.openai.v1 completion envelope.
   */
  routeOpenAiChatCompletion(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: R38AiRouterDlpCreateInput;
  }): OpenAiChatCompletionEnvelope {
    const startedAt = performance.now();
    const { row, degraded } = this.create(params);
    const overheadMs = Number(
      Math.max(0, performance.now() - startedAt).toFixed(3),
    );

    const payload = parsePersistedPayload(row.payloadJson);
    const blocked = payload.blocked ?? row.status === "dlp_blocked";
    const findingsCount = payload.findingsCount ?? 0;
    const dlpAction: R38DlpAction =
      payload.dlpAction ??
      (blocked ? "blocked" : findingsCount > 0 ? "redacted" : "pass");
    const selectedModel = payload.routing?.selectedModel ?? null;

    let finishReason: OpenAiFinishReason = "stop";
    let content =
      payload.responsePreview ??
      "[routed] Sanitized prompt processed by unified AI router.";

    if (blocked) {
      finishReason = "content_filter";
      content =
        "Request blocked by R38 DLP guardrails policy; no raw secret material was persisted or forwarded.";
    } else if (degraded) {
      finishReason = "error";
      content =
        payload.responsePreview ??
        "[SES-2] Deterministic degraded fallback active; sanitized prompt stored without upstream routing.";
    }

    const promptTokens =
      payload.usage?.prompt_tokens ??
      estimateTokens(payload.sanitizedPrompt ?? "");
    const completionTokens =
      payload.usage?.completion_tokens ??
      (blocked ? 0 : estimateTokens(content));
    const totalTokens =
      payload.usage?.total_tokens ?? promptTokens + completionTokens;

    return {
      id: `chatcmpl-${row.id}`,
      object: "chat.completion",
      created: Math.floor(row.createdAt / 1000),
      model: selectedModel ?? (blocked ? "dlp-blocked" : "degraded-fallback"),
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content,
          },
          finish_reason: finishReason,
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
      },
      x_r38_contract: OPEN_AI_ROUTER_CONTRACT,
      x_r38_selected_model: selectedModel,
      x_r38_dlp_action: dlpAction,
      x_r38_pareto_frontier: payload.routing?.paretoFrontier ?? [],
      x_r38_overhead_ms: overheadMs,
      x_r38_fallback_chain: payload.routing?.fallbackChain ?? [],
      x_r38_degraded: degraded,
      x_r38_row_id: row.id,
    };
  }

  list(tenantId: string): FeatureStateRow[] {
    const startMs = Date.now();
    const rows = this.repo.listByTenant(tenantId);
    const latencyMs = Math.max(0, Date.now() - startMs);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: F10_FEATURE_ID,
      operation: "list",
      units: Math.max(1, rows.length),
      latencyMs,
      statusCode: 200,
    });
    return rows;
  }

  getById(tenantId: string, id: string): FeatureStateRow | null {
    const startMs = Date.now();
    const row = this.repo.findById(tenantId, id);
    const latencyMs = Math.max(0, Date.now() - startMs);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: F10_FEATURE_ID,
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
    input: R38AiRouterDlpPatchInput;
  }): FeatureStateRow | null {
    const startMs = Date.now();
    const parsedPatch = R38AiRouterDlpPatchSchema.parse(params.input);
    const existing = this.repo.findById(params.tenantId, params.id);
    if (!existing) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F10_FEATURE_ID,
        operation: "update",
        units: 1,
        latencyMs: Math.max(0, Date.now() - startMs),
        statusCode: 404,
      });
      return null;
    }

    const currentPayload = parsePersistedPayload(existing.payloadJson);
    const nextStatus =
      parsedPatch.status ?? (existing.status as R38AiRouterDlpStatus);
    const nextDlpMode =
      parsedPatch.dlpMode ?? currentPayload.dlpMode ?? "redact";
    const nextPayload: Record<string, unknown> = {
      ...currentPayload,
      status: nextStatus,
      dlpMode: nextDlpMode,
      degraded: nextStatus === "degraded_fallback",
      blocked: nextStatus === "dlp_blocked",
      patchChecksum: sha256Checksum({
        id: params.id,
        expectedVersion: parsedPatch.expectedVersion,
        status: nextStatus,
        dlpMode: nextDlpMode,
      }),
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: parsedPatch.expectedVersion,
      status: nextStatus,
      payload: nextPayload,
    });

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F10_FEATURE_ID,
      operation: "update",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startMs),
      statusCode: updated ? 200 : 404,
    });

    return updated;
  }

  softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
  }): boolean {
    const startMs = Date.now();
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F10_FEATURE_ID,
      operation: "softDelete",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startMs),
      statusCode: deleted ? 200 : 404,
    });
    return deleted;
  }

  streamSse(tenantId: string, id: string): string | null {
    const startMs = Date.now();
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      this.usageLedger.record({
        tenantId,
        actorId: "system",
        featureId: F10_FEATURE_ID,
        operation: "streamSse",
        units: 1,
        latencyMs: Math.max(0, Date.now() - startMs),
        statusCode: 404,
      });
      return null;
    }

    const payload = parsePersistedPayload(row.payloadJson);
    const stream = formatSseStream([
      {
        id: `${row.id}:1`,
        event: "dlp.scan",
        data: {
          rowId: row.id,
          dlpMode: payload.dlpMode ?? "redact",
          dlpAction: payload.dlpAction ?? "pass",
          blocked: payload.blocked ?? row.status === "dlp_blocked",
          findingsCount: payload.findingsCount ?? 0,
        },
      },
      {
        id: `${row.id}:2`,
        event: "router.selected",
        data: {
          rowId: row.id,
          status: row.status,
          degraded: row.status === "degraded_fallback",
          selectedModel: payload.routing?.selectedModel ?? null,
          paretoFrontier: payload.routing?.paretoFrontier ?? [],
          fallbackChain: payload.routing?.fallbackChain ?? [],
          fallbackCode: payload.fallbackCode ?? null,
          auditChecksum: row.auditChecksum,
        },
      },
      {
        id: `${row.id}:3`,
        event: "done",
        data: {
          rowId: row.id,
          version: row.version,
          status: row.status,
        },
      },
    ]);

    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: F10_FEATURE_ID,
      operation: "streamSse",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startMs),
      statusCode: 200,
    });

    return stream;
  }

  private buildDegradedFallbackPayload(
    input: R38AiRouterDlpCreateParsed,
    reason: string,
  ): PersistedRouterDlpPayload {
    const startedAt = performance.now();
    const effectivePrompt = extractEffectivePrompt(input);
    const scan = scanAndSanitizePrompt(effectivePrompt, input.dlpMode);
    const sanitizedMessages = input.messages
      ? sanitizeChatMessages(input.messages, input.dlpMode)
      : null;

    const responsePreview =
      "[SES-2] Deterministic degraded fallback active; sanitized prompt stored without upstream routing.";
    const promptTokens = estimateTokens(scan.sanitizedPrompt);
    const completionTokens = estimateTokens(responsePreview);
    const overheadMs = Number(
      Math.max(0, performance.now() - startedAt).toFixed(3),
    );

    const executionChecksum = sha256Checksum({
      status: "degraded_fallback",
      fallbackCode: "SES-2",
      reason,
      taskType: input.taskType,
      requestedModel: input.model,
      dlpMode: scan.dlpMode,
      findings: scan.findings,
      sanitizedPromptChecksum: scan.sanitizedPromptChecksum,
    });

    return {
      contract: OPEN_AI_ROUTER_CONTRACT,
      taskType: input.taskType,
      requestedModel: input.model,
      dlpMode: scan.dlpMode,
      dlpAction: scan.dlpAction,
      status: "degraded_fallback",
      blocked: scan.blocked,
      degraded: true,
      fallbackCode: "SES-2",
      fallbackReason: reason,
      findingsCount: scan.findingsCount,
      findings: scan.findings,
      sanitizedPrompt: scan.sanitizedPrompt,
      sanitizedMessages,
      promptChecksum: scan.promptChecksum,
      sanitizedPromptChecksum: scan.sanitizedPromptChecksum,
      routing: null,
      responsePreview,
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
      overheadMs,
      executionChecksum,
    };
  }
}
