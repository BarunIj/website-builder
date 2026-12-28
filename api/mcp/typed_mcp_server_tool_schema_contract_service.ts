import {
  type DrizzleFeatureStateRepository,
  type DrizzleUsageLedgerRepository,
  type FeatureStateRow,
} from "../../src/server/prod/db_repositories";
import {
  type CloudEventEnvelope,
  TenantCircuitBreaker,
  buildCloudEvent,
  formatSseStream,
  sha256Checksum,
} from "../../src/server/prod/runtime_primitives";
import {
  type McpCapabilityTokenClaims,
  type McpToolExecutionResult,
  type TypedMcpGatewayAdapter,
  createDefaultMcpGatewayAdapter,
  determineInitialStatus,
  requiresHitlApproval,
  validateJsonSchemaArguments,
  verifyMcpCapabilityToken,
} from "./typed_mcp_server_tool_schema_contract_adapter";
import {
  type McpApproveRequestInput,
  type McpInvokeCreateInput,
  type McpInvokePatchInput,
  type McpInvokeStatus,
  type McpToolDefinition,
  R36_F12_CONTRACT_ID,
  R36_F12_EVENT_SOURCE,
  R36_F12_EVENT_TYPE,
  R36_F12_FEATURE_ID,
  R36_F12_OWNER_ID,
} from "./typed_mcp_server_tool_schema_contract_schema";

export class McpApprovalStateError extends Error {
  readonly code = "INVALID_APPROVAL_STATE_TRANSITION";

  constructor(message: string) {
    super(message);
    this.name = "McpApprovalStateError";
  }
}

export interface McpInvocationPayload {
  featureId: typeof R36_F12_FEATURE_ID;
  ownerId: typeof R36_F12_OWNER_ID;
  contractId: typeof R36_F12_CONTRACT_ID;
  actorId: string;
  tool: McpToolDefinition;
  arguments: Record<string, unknown>;
  argumentsChecksum: string;
  requiresApproval: boolean;
  degraded: boolean;
  capabilityClaims: McpCapabilityTokenClaims | null;
  executionResult: McpToolExecutionResult | null;
  approval: {
    decision: "approve" | "reject";
    decidedBy: string;
    decidedAt: number;
    reason?: string;
  } | null;
  approverNotes?: string;
  lastEvent: CloudEventEnvelope;
}

export interface McpInvocationRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  status: McpInvokeStatus;
  version: number;
  auditChecksum: string;
  createdAt: number;
  updatedAt: number;
  degraded: boolean;
  payload: McpInvocationPayload;
  event: CloudEventEnvelope;
}

export interface TypedMcpServiceOptions {
  signingSecret?: string;
  adapter?: TypedMcpGatewayAdapter;
  breaker?: TenantCircuitBreaker;
  nowMs?: () => number;
}

function toRecord(
  row: FeatureStateRow,
  eventOverride?: CloudEventEnvelope,
): McpInvocationRecord {
  const payload = JSON.parse(row.payloadJson) as McpInvocationPayload;
  return {
    id: row.id,
    tenantId: row.tenantId,
    idempotencyKey: row.idempotencyKey,
    status: row.status as McpInvokeStatus,
    version: row.version,
    auditChecksum: row.auditChecksum,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    degraded: payload.degraded,
    payload,
    event: eventOverride ?? payload.lastEvent,
  };
}

export class TypedMcpServerToolSchemaContractService {
  private readonly signingSecret: string;
  private readonly adapter: TypedMcpGatewayAdapter;
  private readonly breaker: TenantCircuitBreaker;
  private readonly nowMs: () => number;

  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    options: TypedMcpServiceOptions = {},
  ) {
    this.signingSecret = options.signingSecret ?? "";
    this.adapter = options.adapter ?? createDefaultMcpGatewayAdapter();
    this.breaker = options.breaker ?? new TenantCircuitBreaker();
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: McpInvokeCreateInput;
  }): { record: McpInvocationRecord; deduplicated: boolean } {
    const startMs = performance.now();
    const now = this.nowMs();

    const existing = this.repo.findByIdempotencyKey(
      params.tenantId,
      params.idempotencyKey,
    );
    if (existing) {
      const record = toRecord(existing);
      return { record, deduplicated: true };
    }

    validateJsonSchemaArguments(params.input.tool, params.input.arguments);

    let capabilityClaims: McpCapabilityTokenClaims | null = null;
    if (params.input.capabilityToken !== undefined) {
      capabilityClaims = verifyMcpCapabilityToken({
        token: params.input.capabilityToken,
        tenantId: params.tenantId,
        toolName: params.input.tool.name,
        signingSecret: this.signingSecret,
        nowMs: now,
      });
    }

    const breakerOpen = this.breaker.isOpen(params.tenantId);
    const shouldDegrade = params.input.simulateDegraded === true || breakerOpen;
    const hitlRequired = requiresHitlApproval(params.input.tool);
    const initialStatus = determineInitialStatus(
      params.input.tool,
      shouldDegrade,
    );

    let executionResult: McpToolExecutionResult | null = null;
    if (initialStatus === "executed") {
      try {
        executionResult = this.adapter.executeTool({
          tenantId: params.tenantId,
          actorId: params.actorId,
          tool: params.input.tool,
          arguments: params.input.arguments,
          simulateDegraded: false,
        });
        this.breaker.recordSuccess(params.tenantId);
      } catch {
        this.breaker.recordFailure(params.tenantId);
        executionResult = this.adapter.executeTool({
          tenantId: params.tenantId,
          actorId: params.actorId,
          tool: params.input.tool,
          arguments: params.input.arguments,
          simulateDegraded: true,
        });
      }
    } else if (initialStatus === "degraded_fallback") {
      executionResult = this.adapter.executeTool({
        tenantId: params.tenantId,
        actorId: params.actorId,
        tool: params.input.tool,
        arguments: params.input.arguments,
        simulateDegraded: true,
      });
    }

    const finalStatus: McpInvokeStatus =
      executionResult?.degraded === true ? "degraded_fallback" : initialStatus;
    const isDegraded = finalStatus === "degraded_fallback";
    const argumentsChecksum = sha256Checksum(params.input.arguments);

    const event = buildCloudEvent({
      type: R36_F12_EVENT_TYPE,
      source: R36_F12_EVENT_SOURCE,
      subject: `tenant/${params.tenantId}/tool/${params.input.tool.name}`,
      nowMs: now,
      data: {
        featureId: R36_F12_FEATURE_ID,
        contractId: R36_F12_CONTRACT_ID,
        action: "invoke",
        status: finalStatus,
        toolName: params.input.tool.name,
        riskLevel: params.input.tool.riskLevel,
        requiresApproval: hitlRequired,
        degraded: isDegraded,
        argumentsChecksum,
        actorId: params.actorId,
      },
    });

    const payload: McpInvocationPayload = {
      featureId: R36_F12_FEATURE_ID,
      ownerId: R36_F12_OWNER_ID,
      contractId: R36_F12_CONTRACT_ID,
      actorId: params.actorId,
      tool: params.input.tool,
      arguments: params.input.arguments,
      argumentsChecksum,
      requiresApproval: hitlRequired,
      degraded: isDegraded,
      capabilityClaims,
      executionResult,
      approval: null,
      lastEvent: event,
    };

    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status: finalStatus,
      payload,
      nowMs: now,
    });

    const latencyMs = Math.max(0, performance.now() - startMs);
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R36_F12_FEATURE_ID,
      operation: `mcp.invoke.${finalStatus}`,
      units: 1,
      latencyMs,
      statusCode: finalStatus === "pending_approval" ? 202 : 200,
      nowMs: now,
    });

    return { record: toRecord(row, event), deduplicated };
  }

  list(tenantId: string): McpInvocationRecord[] {
    return this.repo.listByTenant(tenantId).map((row) => toRecord(row));
  }

  getById(tenantId: string, id: string): McpInvocationRecord | null {
    const row = this.repo.findById(tenantId, id);
    return row ? toRecord(row) : null;
  }

  findOwnerTenantById(id: string): string | null {
    return this.repo.findOwnerTenantById(id);
  }

  update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: McpInvokePatchInput;
  }): McpInvocationRecord | null {
    const currentRow = this.repo.findById(params.tenantId, params.id);
    if (!currentRow) return null;

    const now = this.nowMs();
    const currentPayload = JSON.parse(
      currentRow.payloadJson,
    ) as McpInvocationPayload;
    const nextStatus =
      params.input.status ?? (currentRow.status as McpInvokeStatus);

    const event = buildCloudEvent({
      type: R36_F12_EVENT_TYPE,
      source: R36_F12_EVENT_SOURCE,
      subject: `tenant/${params.tenantId}/invocation/${params.id}`,
      nowMs: now,
      data: {
        featureId: R36_F12_FEATURE_ID,
        contractId: R36_F12_CONTRACT_ID,
        action: "update",
        previousStatus: currentRow.status,
        status: nextStatus,
        approvalDecision: params.input.approvalDecision,
        actorId: params.actorId,
      },
    });

    const nextPayload: McpInvocationPayload = {
      ...currentPayload,
      degraded: nextStatus === "degraded_fallback",
      ...(params.input.approverNotes !== undefined
        ? { approverNotes: params.input.approverNotes }
        : {}),
      ...(params.input.approvalDecision !== undefined
        ? {
            approval: {
              decision: params.input.approvalDecision,
              decidedBy: params.actorId,
              decidedAt: now,
              reason: params.input.approverNotes,
            },
          }
        : {}),
      lastEvent: event,
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: params.input.expectedVersion,
      status: nextStatus,
      payload: nextPayload,
      nowMs: now,
    });

    if (updated)
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: R36_F12_FEATURE_ID,
        operation: "mcp.invoke.update",
        units: 1,
        latencyMs: 0,
        statusCode: 200,
        nowMs: now,
      });
    return updated ? toRecord(updated, event) : null;
  }

  /**
   * Transitions a pending_approval invocation through HITL approval:
   * - approve: pending_approval -> approved -> executed
   * - reject:  pending_approval -> rejected
   * Enforces optimistic locking via expectedVersion and emits a CloudEvent.
   */
  decideApproval(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: McpApproveRequestInput;
  }): McpInvocationRecord | null {
    const currentRow = this.repo.findById(params.tenantId, params.id);
    if (!currentRow) return null;

    const currentPayload = JSON.parse(
      currentRow.payloadJson,
    ) as McpInvocationPayload;

    if (currentRow.status !== "pending_approval") {
      throw new McpApprovalStateError(
        `Cannot apply approval decision when status is "${currentRow.status}". Expected "pending_approval".`,
      );
    }

    const now = this.nowMs();
    const isApproved = params.input.decision === "approve";
    let finalStatus: McpInvokeStatus = isApproved ? "approved" : "rejected";
    let executionResult = currentPayload.executionResult;

    if (isApproved) {
      try {
        executionResult = this.adapter.executeTool({
          tenantId: params.tenantId,
          actorId: params.actorId,
          tool: currentPayload.tool,
          arguments: currentPayload.arguments,
          simulateDegraded: false,
        });
        this.breaker.recordSuccess(params.tenantId);
        finalStatus = executionResult.degraded
          ? "degraded_fallback"
          : "executed";
      } catch {
        this.breaker.recordFailure(params.tenantId);
        executionResult = this.adapter.executeTool({
          tenantId: params.tenantId,
          actorId: params.actorId,
          tool: currentPayload.tool,
          arguments: currentPayload.arguments,
          simulateDegraded: true,
        });
        finalStatus = "degraded_fallback";
      }
    }

    const event = buildCloudEvent({
      type: R36_F12_EVENT_TYPE,
      source: R36_F12_EVENT_SOURCE,
      subject: `tenant/${params.tenantId}/invocation/${params.id}`,
      nowMs: now,
      data: {
        featureId: R36_F12_FEATURE_ID,
        contractId: R36_F12_CONTRACT_ID,
        action: isApproved ? "approval_approved_executed" : "approval_rejected",
        decision: params.input.decision,
        previousStatus: currentRow.status,
        intermediateStatus: isApproved ? "approved" : undefined,
        status: finalStatus,
        reason: params.input.reason,
        actorId: params.actorId,
      },
    });

    const nextPayload: McpInvocationPayload = {
      ...currentPayload,
      degraded: finalStatus === "degraded_fallback",
      executionResult,
      approval: {
        decision: params.input.decision,
        decidedBy: params.actorId,
        decidedAt: now,
        reason: params.input.reason,
      },
      ...(params.input.reason !== undefined
        ? { approverNotes: params.input.reason }
        : {}),
      lastEvent: event,
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: params.input.expectedVersion,
      status: finalStatus,
      payload: nextPayload,
      nowMs: now,
    });

    if (!updated) return null;

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: R36_F12_FEATURE_ID,
      operation: `mcp.approval.${params.input.decision}`,
      units: 1,
      latencyMs: 0,
      statusCode: 200,
      nowMs: now,
    });

    return toRecord(updated, event);
  }

  softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
  }): boolean {
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
      nowMs: this.nowMs(),
    });
    if (deleted) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: R36_F12_FEATURE_ID,
        operation: "mcp.invoke.delete",
        units: 1,
        latencyMs: 0,
        statusCode: 200,
        nowMs: this.nowMs(),
      });
    }
    return deleted;
  }

  streamSse(tenantId: string, id: string): string | null {
    const record = this.getById(tenantId, id);
    if (!record) return null;

    return formatSseStream([
      {
        id: record.event.id,
        event: R36_F12_EVENT_TYPE,
        data: {
          id: record.id,
          tenantId: record.tenantId,
          status: record.status,
          version: record.version,
          degraded: record.degraded,
          toolName: record.payload.tool.name,
          event: record.event,
        },
      },
    ]);
  }
}
