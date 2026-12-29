import { websiteBuilderEnvSecretVaultGuardF52 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleSecretScanRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  toFeatureRecord,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
  type SecretScanRow,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  decryptVaultSecret,
  encryptVaultSecret,
  scanSourceFilesForLeaks,
  type EncryptedEnvelope,
  type SecretLeakFinding,
} from "./env_secret_vault_guard_adapter";
import {
  CreateVaultSchema,
  EncryptSecretSchema,
  ScanBundleSchema,
  UpdateVaultSchema,
  type CreateVaultInput,
  type EncryptSecretInput,
  type ScanBundleInput,
  type UpdateVaultInput,
  type VaultPayload,
} from "./env_secret_vault_guard_schema";

export { OptimisticLockError };

export class VaultNotFoundError extends Error {
  readonly statusCode = 404;

  constructor(vaultId: string) {
    super(`Env secret vault not found: ${vaultId}`);
    this.name = "VaultNotFoundError";
  }
}

export interface CreateVaultResult {
  record: FeatureRecord<VaultPayload>;
  deduplicated: boolean;
}

export interface ScanBundleResult {
  scan: SecretScanRow;
  blocked: boolean;
  leaks: SecretLeakFinding[];
  missingEnvKeys: string[];
  zodEnvSchemaSnippet: string;
  scanSha256: string;
}

export interface EncryptSecretResult {
  vaultId: string;
  keyName: string;
  envelope: EncryptedEnvelope;
}

export interface DecryptSecretResult {
  vaultId: string;
  keyName: string;
  plaintextValue: string;
}

export class EnvSecretVaultGuardService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly scanRepo: DrizzleSecretScanRepository;
  private readonly ledger: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;
  private readonly nowMs: () => number;

  constructor(db: ProdDb, nowMs: () => number = Date.now) {
    this.nowMs = nowMs;
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderEnvSecretVaultGuardF52 as unknown as FeatureStateTable,
    );
    this.scanRepo = new DrizzleSecretScanRepository(db);
    this.ledger = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, nowMs);
  }

  createVault(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: CreateVaultInput;
  }): CreateVaultResult {
    const startMs = this.nowMs();
    const parsed = CreateVaultSchema.parse(params.input);
    const payload: VaultPayload = {
      name: parsed.name,
      keychainBackend: parsed.keychainBackend,
      blockOnLeakedSecrets: parsed.blockOnLeakedSecrets,
      requiredEnvKeys: parsed.requiredEnvKeys,
    };

    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status: "active",
      payload,
      nowMs: startMs,
    });

    const endMs = this.nowMs();
    this.ledger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: "R36-F52",
      operation: "createVault",
      units: 1,
      latencyMs: Math.max(0, endMs - startMs),
      statusCode: deduplicated ? 200 : 201,
      nowMs: endMs,
    });
    this.breaker.recordSuccess(params.tenantId);

    return {
      record: toFeatureRecord(row) as FeatureRecord<VaultPayload>,
      deduplicated,
    };
  }

  getVault(tenantId: string, vaultId: string): FeatureRecord<VaultPayload> {
    const row = this.repo.findById(tenantId, vaultId);
    if (!row) {
      throw new VaultNotFoundError(vaultId);
    }
    return toFeatureRecord(row) as FeatureRecord<VaultPayload>;
  }

  listVaults(tenantId: string): FeatureRecord<VaultPayload>[] {
    return this.repo
      .listByTenant(tenantId)
      .map((row) => toFeatureRecord(row) as FeatureRecord<VaultPayload>);
  }

  updateVault(params: {
    tenantId: string;
    actorId: string;
    vaultId: string;
    input: UpdateVaultInput;
  }): FeatureRecord<VaultPayload> {
    const startMs = this.nowMs();
    const parsed = UpdateVaultSchema.parse(params.input);
    const existing = this.getVault(params.tenantId, params.vaultId);

    const nextPayload: VaultPayload = {
      name: parsed.name ?? existing.payload.name,
      keychainBackend: existing.payload.keychainBackend,
      blockOnLeakedSecrets:
        parsed.blockOnLeakedSecrets ?? existing.payload.blockOnLeakedSecrets,
      requiredEnvKeys:
        parsed.requiredEnvKeys ?? existing.payload.requiredEnvKeys,
    };
    const nextStatus = parsed.status ?? existing.status;

    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.vaultId,
      expectedVersion: parsed.expectedVersion,
      status: nextStatus,
      payload: nextPayload,
      nowMs: startMs,
    });
    if (!updated) {
      throw new VaultNotFoundError(params.vaultId);
    }

    const endMs = this.nowMs();
    this.ledger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: "R36-F52",
      operation: "updateVault",
      units: 1,
      latencyMs: Math.max(0, endMs - startMs),
      statusCode: 200,
      nowMs: endMs,
    });
    this.breaker.recordSuccess(params.tenantId);

    return toFeatureRecord(updated) as FeatureRecord<VaultPayload>;
  }

  softDeleteVault(params: {
    tenantId: string;
    actorId: string;
    vaultId: string;
  }): { deleted: true; id: string } {
    const startMs = this.nowMs();
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.vaultId,
      nowMs: startMs,
    });
    if (!deleted) {
      throw new VaultNotFoundError(params.vaultId);
    }

    const endMs = this.nowMs();
    this.ledger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: "R36-F52",
      operation: "softDeleteVault",
      units: 1,
      latencyMs: Math.max(0, endMs - startMs),
      statusCode: 200,
      nowMs: endMs,
    });
    this.breaker.recordSuccess(params.tenantId);

    return { deleted: true, id: params.vaultId };
  }

  scanBundle(params: {
    tenantId: string;
    actorId: string;
    input: ScanBundleInput;
  }): ScanBundleResult {
    const startMs = this.nowMs();
    const parsed = ScanBundleSchema.parse(params.input);
    const vault = this.getVault(params.tenantId, parsed.vaultId);

    const report = scanSourceFilesForLeaks(
      parsed.files,
      vault.payload.requiredEnvKeys,
      parsed.envVars,
    );
    const blocked =
      report.leaks.length > 0 && vault.payload.blockOnLeakedSecrets;

    const scan = this.scanRepo.append({
      tenantId: params.tenantId,
      vaultId: parsed.vaultId,
      filesScanned: parsed.files.length,
      leaksDetected: report.leaks.length,
      missingEnvKeys: report.missingEnvKeys.length,
      blocked,
      scanSha256: report.scanSha256,
      nowMs: startMs,
    });

    const endMs = this.nowMs();
    this.ledger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: "R36-F52",
      operation: "scanBundle",
      units: parsed.files.length,
      latencyMs: Math.max(0, endMs - startMs),
      statusCode: blocked ? 422 : 200,
      nowMs: endMs,
    });
    this.breaker.recordSuccess(params.tenantId);

    return {
      scan,
      blocked,
      leaks: report.leaks,
      missingEnvKeys: report.missingEnvKeys,
      zodEnvSchemaSnippet: report.zodEnvSchemaSnippet,
      scanSha256: report.scanSha256,
    };
  }

  listScans(tenantId: string, vaultId: string, limit = 200): SecretScanRow[] {
    this.getVault(tenantId, vaultId);
    return this.scanRepo.listByVault(tenantId, vaultId, limit);
  }

  encryptSecret(params: {
    tenantId: string;
    actorId: string;
    input: EncryptSecretInput;
  }): EncryptSecretResult {
    const startMs = this.nowMs();
    const parsed = EncryptSecretSchema.parse(params.input);
    this.getVault(params.tenantId, parsed.vaultId);

    const envelope = encryptVaultSecret(parsed.plaintextValue, params.tenantId);

    const endMs = this.nowMs();
    this.ledger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: "R36-F52",
      operation: "encryptSecret",
      units: 1,
      latencyMs: Math.max(0, endMs - startMs),
      statusCode: 200,
      nowMs: endMs,
    });
    this.breaker.recordSuccess(params.tenantId);

    return {
      vaultId: parsed.vaultId,
      keyName: parsed.keyName,
      envelope,
    };
  }

  decryptSecret(params: {
    tenantId: string;
    actorId: string;
    vaultId: string;
    keyName: string;
    envelope: EncryptedEnvelope;
  }): DecryptSecretResult {
    const startMs = this.nowMs();
    this.getVault(params.tenantId, params.vaultId);

    const plaintextValue = decryptVaultSecret(params.envelope, params.tenantId);

    const endMs = this.nowMs();
    this.ledger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: "R36-F52",
      operation: "decryptSecret",
      units: 1,
      latencyMs: Math.max(0, endMs - startMs),
      statusCode: 200,
      nowMs: endMs,
    });
    this.breaker.recordSuccess(params.tenantId);

    return {
      vaultId: params.vaultId,
      keyName: params.keyName,
      plaintextValue,
    };
  }
}
