import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderModelLicenseAuditF79 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleModelLicenseAuditRepository,
  DrizzleUsageLedgerRepository,
  type FeatureRecord,
  type FeatureStateTable,
  type ModelLicenseAuditRow,
  OptimisticLockError,
  type ProdDb,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  type AuditModelInput,
  AuditModelSchema,
  COMPUTE_COMBOS,
  type CreateModelRegistryConfigInput,
  CreateModelRegistryConfigSchema,
  type DeploymentCombo,
  ModelLicenseAuditNotFoundError,
  type ModelRegistryConfigPayload,
  QUARANTINED_BLOCKLIST,
  type UpdateModelRegistryConfigInput,
  UpdateModelRegistryConfigSchema,
} from "./model_license_audit_contracts";

export { OptimisticLockError };

export interface ModelAuditExecutionResult {
  audit: ModelLicenseAuditRow;
  verdict: "approved" | "quarantined";
  quarantined: boolean;
  reasons: string[];
  estimatedBuildUsd: number;
  estimatedMonthlyUsd: number;
  deploymentCombo: DeploymentCombo;
  auditSha256: string;
  latencyMs: number;
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

export class ModelLicenseAuditService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly audits: DrizzleModelLicenseAuditRepository;
  private readonly usage: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderModelLicenseAuditF79 as unknown as FeatureStateTable,
    );
    this.audits = new DrizzleModelLicenseAuditRepository(db);
    this.usage = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createConfig(
    tenantId: string,
    actorId: string,
    rawInput: CreateModelRegistryConfigInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<ModelRegistryConfigPayload>; replayed: boolean } {
    const parsed = CreateModelRegistryConfigSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f79_${crypto.randomUUID()}`;
    const payload: ModelRegistryConfigPayload = {
      name: parsed.name,
      allowedLicenses: [...new Set(parsed.allowedLicenses)],
      deploymentCombo: parsed.deploymentCombo,
      enforceEuCompliance: parsed.enforceEuCompliance,
      blockMaasTriggers: parsed.blockMaasTriggers,
    };
    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: idemKey,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });
    if (!deduplicated) {
      this.usage.record({
        tenantId,
        actorId,
        featureId: "R36-F79",
        operation: "create_model_registry_config",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }
    return {
      record: toFeatureRecord<ModelRegistryConfigPayload>(row),
      replayed: deduplicated,
    };
  }

  listConfigs(tenantId: string): FeatureRecord<ModelRegistryConfigPayload>[] {
    return this.repo
      .listByTenant(tenantId)
      .map((row) => toFeatureRecord<ModelRegistryConfigPayload>(row));
  }

  getConfig(
    tenantId: string,
    id: string,
  ): FeatureRecord<ModelRegistryConfigPayload> {
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      throw new ModelLicenseAuditNotFoundError(id);
    }
    return toFeatureRecord<ModelRegistryConfigPayload>(row);
  }

  updateConfig(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateModelRegistryConfigInput,
  ): FeatureRecord<ModelRegistryConfigPayload> {
    const parsed = UpdateModelRegistryConfigSchema.parse(rawInput);
    const existing = this.getConfig(tenantId, id);
    const t0 = performance.now();
    const nextPayload: ModelRegistryConfigPayload = {
      ...existing.payload,
      name: parsed.name ?? existing.payload.name,
      allowedLicenses:
        parsed.allowedLicenses ?? existing.payload.allowedLicenses,
      deploymentCombo:
        parsed.deploymentCombo ?? existing.payload.deploymentCombo,
      enforceEuCompliance:
        parsed.enforceEuCompliance ?? existing.payload.enforceEuCompliance,
      blockMaasTriggers:
        parsed.blockMaasTriggers ?? existing.payload.blockMaasTriggers,
    };
    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion ?? existing.version,
      status: parsed.status ?? existing.status,
      payload: nextPayload,
      nowMs: this.nowMs(),
    });
    if (!updated) {
      throw new ModelLicenseAuditNotFoundError(id);
    }
    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F79",
      operation: "update_model_registry_config",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });
    return toFeatureRecord<ModelRegistryConfigPayload>(updated);
  }

  deleteConfig(tenantId: string, actorId: string, id: string): boolean {
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });
    if (!deleted) {
      throw new ModelLicenseAuditNotFoundError(id);
    }
    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F79",
      operation: "delete_model_registry_config",
      units: 1,
      latencyMs: 1,
      statusCode: 200,
      nowMs: this.nowMs(),
    });
    return true;
  }

  auditModel(
    tenantId: string,
    actorId: string,
    registryId: string,
    rawInput: AuditModelInput,
  ): ModelAuditExecutionResult {
    const config = this.getConfig(tenantId, registryId);
    const parsed = AuditModelSchema.parse(rawInput);
    const t0 = performance.now();

    this.breaker.recordSuccess(tenantId);

    const reasons: string[] = [];
    const normalizedLicense = parsed.weightLicense.trim().toLowerCase();
    const allowedSet = new Set(
      config.payload.allowedLicenses.map((l) => l.trim().toLowerCase()),
    );
    if (!allowedSet.has(normalizedLicense)) {
      reasons.push(
        `License '${parsed.weightLicense}' is not in the commercial-safe allowlist.`,
      );
    }

    for (const rule of QUARANTINED_BLOCKLIST) {
      const lowerId = parsed.modelId.toLowerCase();
      const hit = rule.matchPatterns.some((p) => lowerId.includes(p));
      if (hit) {
        if (rule.maasTrigger && config.payload.blockMaasTriggers) {
          reasons.push(rule.reason);
        } else if (rule.euRestriction && config.payload.enforceEuCompliance) {
          reasons.push(rule.reason);
        }
      }
    }

    if (parsed.hasMaasClause && config.payload.blockMaasTriggers) {
      reasons.push("Model carries restrictive MaaS clause.");
    }
    if (parsed.hasEuRestriction && config.payload.enforceEuCompliance) {
      reasons.push("Model carries EU distribution/usage restriction.");
    }

    const quarantined = reasons.length > 0;
    const verdict: "approved" | "quarantined" = quarantined
      ? "quarantined"
      : "approved";
    const combo = COMPUTE_COMBOS[config.payload.deploymentCombo];
    const estimatedBuildUsd = combo.estimatedBuildUsd;
    const estimatedMonthlyUsd = Number(
      (estimatedBuildUsd * parsed.buildsPerMonth).toFixed(2),
    );
    const auditSha256 = sha256Hex(
      `${registryId}:${parsed.modelId}:${parsed.weightLicense}:${verdict}:${reasons.join("|")}`,
    );
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));

    const audit = this.audits.record({
      tenantId,
      registryId,
      modelId: parsed.modelId,
      weightLicense: parsed.weightLicense,
      verdict,
      quarantined,
      estimatedBuildUsd,
      auditSha256,
      nowMs: this.nowMs(),
    });

    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F79",
      operation: "audit_model_license",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return {
      audit,
      verdict,
      quarantined,
      reasons,
      estimatedBuildUsd,
      estimatedMonthlyUsd,
      deploymentCombo: config.payload.deploymentCombo,
      auditSha256,
      latencyMs,
    };
  }

  listAudits(
    tenantId: string,
    registryId: string,
    limit = 100,
  ): ModelLicenseAuditRow[] {
    this.getConfig(tenantId, registryId);
    return this.audits.listByRegistry(tenantId, registryId, limit);
  }
}
