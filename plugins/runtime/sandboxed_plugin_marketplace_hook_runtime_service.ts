import crypto from "node:crypto";
import { websiteBuilderInstalledExtensionsF32 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzlePluginInvocationRepository,
  OptimisticLockError,
  type FeatureStateRow,
  type PluginInvocationRow,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  sha256Checksum,
  TenantCircuitBreaker,
  type CloudEventEnvelope,
} from "../../src/server/prod/runtime_primitives";
import {
  CapabilityDeniedError,
  executeSandboxedHook,
  ManifestSignatureError,
  verifyPluginManifest,
} from "./sandboxed_plugin_marketplace_hook_runtime_adapter";
import {
  ExecutePluginHookSchema,
  F32_CLOUD_EVENT_TYPE,
  F32_CONTRACT,
  F32_FEATURE_ID,
  PluginInstallSchema,
  PluginPatchSchema,
  type ExecutePluginHookInput,
  type PluginInstallInput,
  type PluginPatchInput,
} from "./sandboxed_plugin_marketplace_hook_runtime_schema";

export { CapabilityDeniedError, ManifestSignatureError, OptimisticLockError };

interface StoredPluginPayload {
  featureId: string;
  contract: string;
  actorId: string;
  pluginSlug: string;
  version: string;
  capabilities: string[];
  manifestSignatureHex?: string;
  codeSource: string;
  codeSha256: string;
  maxExecMs: number;
}

export class R36SandboxedPluginRuntimeService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly invocationRepo: DrizzlePluginInvocationRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly manifestSecret: string;

  constructor(params: {
    db: ProdDb;
    manifestSecret?: string;
    circuitBreaker?: TenantCircuitBreaker;
  }) {
    this.repo = new DrizzleFeatureStateRepository(
      params.db,
      websiteBuilderInstalledExtensionsF32,
    );
    this.invocationRepo = new DrizzlePluginInvocationRepository(params.db);
    this.circuitBreaker = params.circuitBreaker ?? new TenantCircuitBreaker();
    this.manifestSecret =
      params.manifestSecret ?? crypto.randomBytes(32).toString("hex");
  }

  installPlugin(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: PluginInstallInput,
  ): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
  } {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error("CIRCUIT_BREAKER_OPEN");
    }

    const parsed = PluginInstallSchema.parse(rawInput);

    if (parsed.manifestSignatureHex) {
      const valid = verifyPluginManifest(
        {
          pluginSlug: parsed.pluginSlug,
          version: parsed.version,
          capabilities: parsed.capabilities,
          codeSource: parsed.codeSource,
        },
        parsed.manifestSignatureHex,
        this.manifestSecret,
      );
      if (!valid) {
        this.circuitBreaker.recordFailure(tenantId);
        throw new ManifestSignatureError();
      }
    }

    const payload: StoredPluginPayload = {
      featureId: F32_FEATURE_ID,
      contract: F32_CONTRACT,
      actorId,
      pluginSlug: parsed.pluginSlug,
      version: parsed.version,
      capabilities: parsed.capabilities,
      manifestSignatureHex: parsed.manifestSignatureHex,
      codeSource: parsed.codeSource,
      codeSha256: sha256Checksum(parsed.codeSource),
      maxExecMs: parsed.maxExecMs,
    };

    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey,
      status: "active",
      payload,
    });

    this.circuitBreaker.recordSuccess(tenantId);

    const event = buildCloudEvent({
      type: F32_CLOUD_EVENT_TYPE,
      source: `/tenants/${tenantId}/plugins/runtime`,
      subject: row.id,
      data: {
        action: "plugin.installed",
        pluginId: row.id,
        pluginSlug: parsed.pluginSlug,
        version: parsed.version,
        capabilities: parsed.capabilities,
        deduplicated,
      },
    });

    return { row, deduplicated, event };
  }

  listPlugins(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.repo.listByTenant(tenantId, limit);
  }

  getPlugin(tenantId: string, id: string): FeatureStateRow | null {
    return this.repo.findById(tenantId, id);
  }

  updatePlugin(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: PluginPatchInput,
  ): { row: FeatureStateRow; event: CloudEventEnvelope } {
    const parsed = PluginPatchSchema.parse(rawInput);
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      throw new Error(`Plugin not found: ${id}`);
    }

    const current = JSON.parse(existing.payloadJson) as StoredPluginPayload;
    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: {
        ...current,
        actorId,
        capabilities: parsed.capabilities ?? current.capabilities,
      },
    });

    if (!updated) {
      throw new OptimisticLockError(parsed.expectedVersion, existing.version);
    }

    const event = buildCloudEvent({
      type: F32_CLOUD_EVENT_TYPE,
      source: `/tenants/${tenantId}/plugins/runtime`,
      subject: updated.id,
      data: {
        action: "plugin.updated",
        pluginId: updated.id,
        status: updated.status,
        version: updated.version,
      },
    });

    return { row: updated, event };
  }

  softDeletePlugin(
    tenantId: string,
    _actorId: string,
    id: string,
  ): { deleted: boolean } {
    const deleted = this.repo.softDelete({ tenantId, id });
    return { deleted };
  }

  executeHook(
    tenantId: string,
    _actorId: string,
    rawInput: ExecutePluginHookInput,
  ): {
    invocation: PluginInvocationRow;
    result: unknown;
    durationMs: number;
    outputSha256: string;
  } {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error("CIRCUIT_BREAKER_OPEN");
    }

    const parsed = ExecutePluginHookSchema.parse(rawInput);
    const pluginRow = this.repo.findById(tenantId, parsed.pluginId);
    if (!pluginRow) {
      throw new Error(`Plugin not found: ${parsed.pluginId}`);
    }
    if (pluginRow.status !== "active") {
      throw new Error(
        `Plugin is not active (status=${pluginRow.status}): ${parsed.pluginId}`,
      );
    }

    const plugin = JSON.parse(pluginRow.payloadJson) as StoredPluginPayload;

    try {
      const execResult = executeSandboxedHook({
        codeSource: plugin.codeSource,
        hookName: parsed.hookName,
        requiredCapability: parsed.requiredCapability,
        grantedCapabilities: plugin.capabilities,
        context: parsed.context,
        maxExecMs: plugin.maxExecMs,
      });

      const invocation = this.invocationRepo.append({
        tenantId,
        pluginId: parsed.pluginId,
        hookName: parsed.hookName,
        capabilityUsed: parsed.requiredCapability,
        durationMs: execResult.durationMs,
        status: "ok",
        outputSha256: execResult.outputSha256,
      });

      this.circuitBreaker.recordSuccess(tenantId);

      return {
        invocation,
        result: execResult.result,
        durationMs: execResult.durationMs,
        outputSha256: execResult.outputSha256,
      };
    } catch (error) {
      if (error instanceof CapabilityDeniedError) {
        this.invocationRepo.append({
          tenantId,
          pluginId: parsed.pluginId,
          hookName: parsed.hookName,
          capabilityUsed: parsed.requiredCapability,
          durationMs: 0,
          status: "denied",
          outputSha256: sha256Checksum({
            error: error.code,
            requiredCapability: parsed.requiredCapability,
          }),
        });
        throw error;
      }

      this.circuitBreaker.recordFailure(tenantId);
      throw error;
    }
  }

  listInvocations(
    tenantId: string,
    pluginId: string,
    limit = 200,
  ): PluginInvocationRow[] {
    return this.invocationRepo.listByPlugin(tenantId, pluginId, limit);
  }
}
