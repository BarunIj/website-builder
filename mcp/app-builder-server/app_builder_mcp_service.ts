import crypto from "node:crypto";
import { websiteBuilderAppBuilderMcpF75 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleMcpInvocationRepository,
  DrizzleUsageLedgerRepository,
  type FeatureRecord,
  type FeatureStateTable,
  type McpInvocationRow,
  type ProdDb,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import {
  TenantCircuitBreaker,
  hmacSha256Hex,
  sha256Checksum,
} from "../../src/server/prod/runtime_primitives";
import {
  type ActiveSandbox,
  AgentAccessDeniedError,
  AppBuilderMcpNotFoundError,
  type AppBuilderMcpPayload,
  CreateAppBuilderMcpSchema,
  FEATURE_ID_F75,
  InvokeMcpToolSchema,
  type McpInvocationResult,
  SandboxQuotaExceededError,
  UpdateAppBuilderMcpSchema,
} from "./app_builder_mcp_contracts";

const DEFAULT_SIGNING_SECRET = "r36-f75-sandbox-preview-signing-key";

function normalizeBaseUrl(rawUrl: string): string {
  return rawUrl.replace(/\/+$/, "");
}

function isAgentAuthorized(
  agentId: string,
  allowedPrefixes: readonly string[],
): boolean {
  return allowedPrefixes.some((prefix) => agentId.startsWith(prefix));
}

export class AppBuilderMcpService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly invocationRepo: DrizzleMcpInvocationRepository;
  private readonly usageLedger: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly signingSecret: string;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
    signingSecret: string = process.env.R36_F75_SANDBOX_SECRET ??
      DEFAULT_SIGNING_SECRET,
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderAppBuilderMcpF75 as unknown as FeatureStateTable,
    );
    this.invocationRepo = new DrizzleMcpInvocationRepository(db);
    this.usageLedger = new DrizzleUsageLedgerRepository(db);
    this.circuitBreaker = new TenantCircuitBreaker(5, 30_000, 30_000, nowMs);
    this.signingSecret = signingSecret;
  }

  createServer(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
    idempotencyKey?: string,
  ): { record: FeatureRecord<AppBuilderMcpPayload>; replayed: boolean } {
    const startedAt = performance.now();
    const input = CreateAppBuilderMcpSchema.parse(rawInput);
    const effectiveKey = idempotencyKey ?? `f75-create-${crypto.randomUUID()}`;
    const payload: AppBuilderMcpPayload = {
      name: input.name,
      maxConcurrentSandboxes: input.maxConcurrentSandboxes,
      previewBaseUrl: normalizeBaseUrl(input.previewBaseUrl),
      allowedAgentPrefixes: [...input.allowedAgentPrefixes],
      slaTargetMs: input.slaTargetMs,
      activeSandboxes: [],
      lastInvokedAt: null,
    };

    const now = this.nowMs();
    const { row, deduplicated } = this.repo.create({
      id: `mcps_${crypto.randomUUID()}`,
      tenantId,
      idempotencyKey: effectiveKey,
      status: "active",
      payload,
      nowMs: now,
    });

    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    this.usageLedger.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID_F75,
      operation: "create_server",
      units: deduplicated ? 0 : 1,
      latencyMs,
      statusCode: deduplicated ? 200 : 201,
      nowMs: now,
    });

    return {
      record: toFeatureRecord<AppBuilderMcpPayload>(row),
      replayed: deduplicated,
    };
  }

  getServer(
    tenantId: string,
    id: string,
  ): FeatureRecord<AppBuilderMcpPayload> | null {
    const row = this.repo.findById(tenantId, id);
    return row ? toFeatureRecord<AppBuilderMcpPayload>(row) : null;
  }

  listServers(
    tenantId: string,
    limit = 50,
  ): Array<FeatureRecord<AppBuilderMcpPayload>> {
    return this.repo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<AppBuilderMcpPayload>(row));
  }

  updateServer(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): FeatureRecord<AppBuilderMcpPayload> {
    const startedAt = performance.now();
    const input = UpdateAppBuilderMcpSchema.parse(rawInput);
    const existing = this.getServer(tenantId, id);
    if (!existing) {
      throw new AppBuilderMcpNotFoundError(
        `App-builder MCP server "${id}" not found.`,
      );
    }

    const nextPayload: AppBuilderMcpPayload = {
      ...existing.payload,
      name: input.name ?? existing.payload.name,
      maxConcurrentSandboxes:
        input.maxConcurrentSandboxes ?? existing.payload.maxConcurrentSandboxes,
      previewBaseUrl:
        input.previewBaseUrl !== undefined
          ? normalizeBaseUrl(input.previewBaseUrl)
          : existing.payload.previewBaseUrl,
      allowedAgentPrefixes:
        input.allowedAgentPrefixes !== undefined
          ? [...input.allowedAgentPrefixes]
          : existing.payload.allowedAgentPrefixes,
      slaTargetMs: input.slaTargetMs ?? existing.payload.slaTargetMs,
    };

    const now = this.nowMs();
    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status ?? existing.status,
      payload: nextPayload,
      nowMs: now,
    });

    if (!updated) {
      throw new AppBuilderMcpNotFoundError(
        `App-builder MCP server "${id}" not found.`,
      );
    }

    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    this.usageLedger.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID_F75,
      operation: "update_server",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: now,
    });

    return toFeatureRecord<AppBuilderMcpPayload>(updated);
  }

  deleteServer(tenantId: string, actorId: string, id: string): boolean {
    const startedAt = performance.now();
    const now = this.nowMs();
    const deleted = this.repo.softDelete({ tenantId, id, nowMs: now });
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    this.usageLedger.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID_F75,
      operation: "delete_server",
      units: deleted ? 1 : 0,
      latencyMs,
      statusCode: deleted ? 200 : 404,
      nowMs: now,
    });
    return deleted;
  }

  invokeTool(
    tenantId: string,
    actorId: string,
    serverId: string,
    rawInput: unknown,
  ): McpInvocationResult {
    const startedAt = performance.now();
    const input = InvokeMcpToolSchema.parse(rawInput);
    const server = this.getServer(tenantId, serverId);
    if (!server) {
      throw new AppBuilderMcpNotFoundError(
        `App-builder MCP server "${serverId}" not found.`,
      );
    }

    const now = this.nowMs();
    const maxCap = Math.min(3, server.payload.maxConcurrentSandboxes);
    const currentSandboxes = [...server.payload.activeSandboxes];

    if (
      !isAgentAuthorized(input.agentId, server.payload.allowedAgentPrefixes)
    ) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      const resultSha256 = sha256Checksum({
        serverId,
        toolName: input.toolName,
        agentId: input.agentId,
        error: "AGENT_ACCESS_DENIED",
        activeSandboxes: currentSandboxes.length,
        now,
      });
      this.invocationRepo.record({
        tenantId,
        serverId,
        toolName: input.toolName,
        agentId: input.agentId,
        activeSandboxes: currentSandboxes.length,
        latencyMs,
        succeeded: false,
        resultSha256,
        nowMs: now,
      });
      this.usageLedger.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID_F75,
        operation: `mcp:${input.toolName}`,
        units: 1,
        latencyMs,
        statusCode: 403,
        nowMs: now,
      });
      throw new AgentAccessDeniedError(input.agentId);
    }

    if (input.toolName === "scaffold_app") {
      if (currentSandboxes.length >= maxCap) {
        const latencyMs = Math.max(
          0,
          Math.round(performance.now() - startedAt),
        );
        const resultSha256 = sha256Checksum({
          serverId,
          toolName: input.toolName,
          agentId: input.agentId,
          error: "SANDBOX_QUOTA_EXCEEDED",
          activeSandboxes: currentSandboxes.length,
          maxConcurrentSandboxes: maxCap,
          now,
        });
        this.invocationRepo.record({
          tenantId,
          serverId,
          toolName: input.toolName,
          agentId: input.agentId,
          activeSandboxes: currentSandboxes.length,
          latencyMs,
          succeeded: false,
          resultSha256,
          nowMs: now,
        });
        this.usageLedger.record({
          tenantId,
          actorId,
          featureId: FEATURE_ID_F75,
          operation: "mcp:scaffold_app",
          units: 1,
          latencyMs,
          statusCode: 429,
          nowMs: now,
        });
        throw new SandboxQuotaExceededError(currentSandboxes.length, maxCap);
      }

      const templateName = input.templateName ?? "default-web-app";
      const sandboxId = `sbx_${crypto.randomUUID().slice(0, 12)}`;
      const signatureToken = hmacSha256Hex(
        `${tenantId}:${serverId}:${sandboxId}:${input.agentId}:${now}`,
        this.signingSecret,
      );
      const previewUrl = `${normalizeBaseUrl(server.payload.previewBaseUrl)}/sandboxes/${sandboxId}?token=${signatureToken}`;
      const sandbox: ActiveSandbox = {
        sandboxId,
        agentId: input.agentId,
        templateName,
        previewUrl,
        workspacePath: `/sandboxes/${tenantId}/${sandboxId}`,
        signatureToken,
        createdAt: now,
      };

      const nextSandboxes = [...currentSandboxes, sandbox];
      const nextPayload: AppBuilderMcpPayload = {
        ...server.payload,
        activeSandboxes: nextSandboxes,
        lastInvokedAt: now,
      };
      const updated = this.repo.updateWithOptimisticLock({
        tenantId,
        id: serverId,
        expectedVersion: server.version,
        payload: nextPayload,
        nowMs: now,
      });
      if (!updated) {
        throw new AppBuilderMcpNotFoundError(
          `App-builder MCP server "${serverId}" not found.`,
        );
      }

      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      const withinSla = latencyMs <= server.payload.slaTargetMs;
      const resultSha256 = sha256Checksum({
        serverId,
        toolName: input.toolName,
        agentId: input.agentId,
        sandboxId,
        previewUrl,
        activeSandboxes: nextSandboxes.length,
        withinSla,
      });
      const invocationRow = this.invocationRepo.record({
        tenantId,
        serverId,
        toolName: input.toolName,
        agentId: input.agentId,
        activeSandboxes: nextSandboxes.length,
        latencyMs,
        succeeded: true,
        resultSha256,
        nowMs: now,
      });
      this.usageLedger.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID_F75,
        operation: "mcp:scaffold_app",
        units: 1,
        latencyMs,
        statusCode: 200,
        nowMs: now,
      });
      this.circuitBreaker.recordSuccess(tenantId);

      return {
        invocationId: invocationRow.id,
        serverId,
        toolName: input.toolName,
        agentId: input.agentId,
        activeSandboxes: nextSandboxes.length,
        maxConcurrentSandboxes: maxCap,
        latencyMs,
        withinSla,
        resultSha256,
        sandbox,
        previewUrl,
        serverVersion: updated.version,
      };
    }

    if (input.toolName === "preview_artifact") {
      const target = input.sandboxId
        ? currentSandboxes.find((s) => s.sandboxId === input.sandboxId)
        : (currentSandboxes.find((s) => s.agentId === input.agentId) ??
          currentSandboxes[0]);

      if (!target) {
        const latencyMs = Math.max(
          0,
          Math.round(performance.now() - startedAt),
        );
        const resultSha256 = sha256Checksum({
          serverId,
          toolName: input.toolName,
          agentId: input.agentId,
          sandboxId: input.sandboxId ?? null,
          error: "SANDBOX_NOT_FOUND",
          activeSandboxes: currentSandboxes.length,
        });
        this.invocationRepo.record({
          tenantId,
          serverId,
          toolName: input.toolName,
          agentId: input.agentId,
          activeSandboxes: currentSandboxes.length,
          latencyMs,
          succeeded: false,
          resultSha256,
          nowMs: now,
        });
        this.usageLedger.record({
          tenantId,
          actorId,
          featureId: FEATURE_ID_F75,
          operation: "mcp:preview_artifact",
          units: 1,
          latencyMs,
          statusCode: 404,
          nowMs: now,
        });
        throw new AppBuilderMcpNotFoundError(
          `Sandbox "${input.sandboxId ?? "none"}" not found for server "${serverId}".`,
        );
      }

      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      const withinSla = latencyMs <= server.payload.slaTargetMs;
      const resultSha256 = sha256Checksum({
        serverId,
        toolName: input.toolName,
        agentId: input.agentId,
        sandboxId: target.sandboxId,
        previewUrl: target.previewUrl,
        activeSandboxes: currentSandboxes.length,
      });
      const invocationRow = this.invocationRepo.record({
        tenantId,
        serverId,
        toolName: input.toolName,
        agentId: input.agentId,
        activeSandboxes: currentSandboxes.length,
        latencyMs,
        succeeded: true,
        resultSha256,
        nowMs: now,
      });
      this.usageLedger.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID_F75,
        operation: "mcp:preview_artifact",
        units: 1,
        latencyMs,
        statusCode: 200,
        nowMs: now,
      });

      return {
        invocationId: invocationRow.id,
        serverId,
        toolName: input.toolName,
        agentId: input.agentId,
        activeSandboxes: currentSandboxes.length,
        maxConcurrentSandboxes: maxCap,
        latencyMs,
        withinSla,
        resultSha256,
        sandbox: target,
        previewUrl: target.previewUrl,
        serverVersion: server.version,
      };
    }

    if (input.toolName === "release_sandbox") {
      const targetIndex = input.sandboxId
        ? currentSandboxes.findIndex((s) => s.sandboxId === input.sandboxId)
        : -1;
      if (targetIndex < 0) {
        const latencyMs = Math.max(
          0,
          Math.round(performance.now() - startedAt),
        );
        const resultSha256 = sha256Checksum({
          serverId,
          toolName: input.toolName,
          agentId: input.agentId,
          sandboxId: input.sandboxId ?? null,
          error: "SANDBOX_NOT_FOUND",
          activeSandboxes: currentSandboxes.length,
        });
        this.invocationRepo.record({
          tenantId,
          serverId,
          toolName: input.toolName,
          agentId: input.agentId,
          activeSandboxes: currentSandboxes.length,
          latencyMs,
          succeeded: false,
          resultSha256,
          nowMs: now,
        });
        this.usageLedger.record({
          tenantId,
          actorId,
          featureId: FEATURE_ID_F75,
          operation: "mcp:release_sandbox",
          units: 1,
          latencyMs,
          statusCode: 404,
          nowMs: now,
        });
        throw new AppBuilderMcpNotFoundError(
          `Sandbox "${input.sandboxId ?? "none"}" not found for server "${serverId}".`,
        );
      }

      const [released] = currentSandboxes.splice(targetIndex, 1);
      const nextPayload: AppBuilderMcpPayload = {
        ...server.payload,
        activeSandboxes: currentSandboxes,
        lastInvokedAt: now,
      };
      const updated = this.repo.updateWithOptimisticLock({
        tenantId,
        id: serverId,
        expectedVersion: server.version,
        payload: nextPayload,
        nowMs: now,
      });
      if (!updated) {
        throw new AppBuilderMcpNotFoundError(
          `App-builder MCP server "${serverId}" not found.`,
        );
      }

      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      const withinSla = latencyMs <= server.payload.slaTargetMs;
      const resultSha256 = sha256Checksum({
        serverId,
        toolName: input.toolName,
        agentId: input.agentId,
        releasedSandboxId: released.sandboxId,
        activeSandboxes: currentSandboxes.length,
      });
      const invocationRow = this.invocationRepo.record({
        tenantId,
        serverId,
        toolName: input.toolName,
        agentId: input.agentId,
        activeSandboxes: currentSandboxes.length,
        latencyMs,
        succeeded: true,
        resultSha256,
        nowMs: now,
      });
      this.usageLedger.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID_F75,
        operation: "mcp:release_sandbox",
        units: 1,
        latencyMs,
        statusCode: 200,
        nowMs: now,
      });

      return {
        invocationId: invocationRow.id,
        serverId,
        toolName: input.toolName,
        agentId: input.agentId,
        activeSandboxes: currentSandboxes.length,
        maxConcurrentSandboxes: maxCap,
        latencyMs,
        withinSla,
        resultSha256,
        releasedSandboxId: released.sandboxId,
        serverVersion: updated.version,
      };
    }

    // list_sandboxes
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    const withinSla = latencyMs <= server.payload.slaTargetMs;
    const resultSha256 = sha256Checksum({
      serverId,
      toolName: input.toolName,
      agentId: input.agentId,
      activeSandboxes: currentSandboxes.length,
    });
    const invocationRow = this.invocationRepo.record({
      tenantId,
      serverId,
      toolName: input.toolName,
      agentId: input.agentId,
      activeSandboxes: currentSandboxes.length,
      latencyMs,
      succeeded: true,
      resultSha256,
      nowMs: now,
    });
    this.usageLedger.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID_F75,
      operation: "mcp:list_sandboxes",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: now,
    });

    return {
      invocationId: invocationRow.id,
      serverId,
      toolName: input.toolName,
      agentId: input.agentId,
      activeSandboxes: currentSandboxes.length,
      maxConcurrentSandboxes: maxCap,
      latencyMs,
      withinSla,
      resultSha256,
      sandboxes: currentSandboxes,
      serverVersion: server.version,
    };
  }

  listInvocations(
    tenantId: string,
    serverId: string,
    limit = 200,
  ): McpInvocationRow[] {
    return this.invocationRepo.listByServer(tenantId, serverId, limit);
  }
}
