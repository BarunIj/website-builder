import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  DrizzleVaultEnvelopeRepository,
  type FeatureStateRow,
  type VaultEnvelopeRow,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  evaluateRebacVaultAccess,
  F18_CONTRACT,
  sealVaultEnvelope,
  unsealVaultEnvelope,
  VaultCryptoError,
} from "./r08_zero_knowledge_e2ee_sensitive_vault_mode_adapter";
import {
  type E2eeVaultCreateInput,
  type E2eeVaultPatchInput,
  type E2eeVaultUnsealInput,
  F18_CLOUD_EVENT_TYPE,
  F18_FEATURE_ID,
  F18_OWNER_ID,
} from "./r08_zero_knowledge_e2ee_sensitive_vault_mode_schema";

export interface VaultAuditPayload {
  featureId: typeof F18_FEATURE_ID;
  ownerId: typeof F18_OWNER_ID;
  contract: typeof F18_CONTRACT;
  vaultKeyId: string;
  envelopeId: string;
  keyVersion: number;
  algorithm: "aes-256-gcm";
  aadSha256: string;
  allowedSubjects: string[];
  actorId: string;
  degraded: boolean;
  zeroKnowledge: true;
  updatedBy?: string;
}

export interface CreateVaultResult {
  row: FeatureStateRow;
  envelope: VaultEnvelopeRow;
  deduplicated: boolean;
  degraded: boolean;
  event: CloudEventEnvelope<Record<string, unknown>>;
  latencyMs: number;
}

export interface UnsealVaultResult {
  plaintext: string;
  envelopeId: string;
  vaultKeyId: string;
  rebacLatencyMs: number;
}

export interface R08ZeroKnowledgeE2eeVaultServiceOptions {
  vaultEnvelopes: DrizzleVaultEnvelopeRepository;
  breaker?: TenantCircuitBreaker;
}

function parseAuditPayload(row: FeatureStateRow): VaultAuditPayload {
  const raw = JSON.parse(row.payloadJson) as Record<string, unknown>;

  return {
    featureId: F18_FEATURE_ID,
    ownerId: F18_OWNER_ID,
    contract: F18_CONTRACT,
    vaultKeyId: String(raw.vaultKeyId ?? ""),
    envelopeId: String(raw.envelopeId ?? ""),
    keyVersion: Number(raw.keyVersion ?? 1),
    algorithm: "aes-256-gcm",
    aadSha256: String(raw.aadSha256 ?? ""),
    allowedSubjects: Array.isArray(raw.allowedSubjects)
      ? raw.allowedSubjects.map((s) => String(s))
      : [],
    actorId: String(raw.actorId ?? "actor:unknown"),
    degraded: Boolean(raw.degraded ?? false),
    zeroKnowledge: true,
    updatedBy: raw.updatedBy ? String(raw.updatedBy) : undefined,
  };
}

export class R08ZeroKnowledgeE2eeVaultService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly usageLedger: DrizzleUsageLedgerRepository;
  private readonly vaultEnvelopes: DrizzleVaultEnvelopeRepository;
  private readonly breaker?: TenantCircuitBreaker;

  constructor(
    repo: DrizzleFeatureStateRepository,
    usageLedger: DrizzleUsageLedgerRepository,
    opts: R08ZeroKnowledgeE2eeVaultServiceOptions,
  ) {
    this.repo = repo;
    this.usageLedger = usageLedger;
    this.vaultEnvelopes = opts.vaultEnvelopes;
    this.breaker = opts.breaker;
  }

  private async recordUsage(entry: {
    tenantId: string;
    actorId: string;
    operation: string;
    units: number;
    metadata: Record<string, unknown>;
  }): Promise<void> {
    const ledgerAny = this.usageLedger as unknown as Record<string, unknown>;
    if (typeof ledgerAny.record === "function") {
      await (ledgerAny.record as (arg: Record<string, unknown>) => unknown)({
        tenantId: entry.tenantId,
        featureId: F18_FEATURE_ID,
        actorId: entry.actorId,
        operation: entry.operation,
        units: entry.units,
        latencyMs: 1,
        statusCode: 200,
        metadata: entry.metadata,
      });
    } else if (typeof ledgerAny.recordUsage === "function") {
      await (
        ledgerAny.recordUsage as (arg: Record<string, unknown>) => unknown
      )({
        tenantId: entry.tenantId,
        featureId: F18_FEATURE_ID,
        actorId: entry.actorId,
        operation: entry.operation,
        units: entry.units,
        latencyMs: 1,
        statusCode: 200,
        metadata: entry.metadata,
      });
    } else if (typeof ledgerAny.append === "function") {
      await (ledgerAny.append as (arg: Record<string, unknown>) => unknown)({
        tenantId: entry.tenantId,
        featureId: F18_FEATURE_ID,
        actorId: entry.actorId,
        operation: entry.operation,
        units: entry.units,
        latencyMs: 1,
        statusCode: 200,
        metadata: entry.metadata,
      });
    }
  }

  async create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: E2eeVaultCreateInput;
  }): Promise<CreateVaultResult> {
    const startNs = process.hrtime.bigint();
    const { tenantId, actorId, idempotencyKey, input } = params;

    let degraded = Boolean(input.simulateDegraded);
    if (this.breaker) {
      const breakerAny = this.breaker as unknown as Record<string, unknown>;
      if (degraded && typeof breakerAny.recordFailure === "function") {
        (breakerAny.recordFailure as (t: string) => void)(tenantId);
      } else if (
        typeof breakerAny.isOpen === "function" &&
        (breakerAny.isOpen as (t: string) => boolean)(tenantId)
      ) {
        degraded = true;
      }
    }

    const sealed = sealVaultEnvelope({
      tenantId,
      vaultKeyId: input.vaultKeyId,
      plaintext: input.plaintextSecret,
      passphrase: input.clientPassphrase,
      keyVersion: input.keyVersion,
    });

    const envelope = await this.vaultEnvelopes.storeEnvelope({
      tenantId,
      vaultKeyId: input.vaultKeyId,
      algorithm: sealed.algorithm,
      ivBase64: sealed.ivBase64,
      authTagBase64: sealed.authTagBase64,
      ciphertextBase64: sealed.ciphertextBase64,
      aadSha256: sealed.aadSha256,
      keyVersion: input.keyVersion,
      nowMs: Date.now(),
    });

    const auditPayload: VaultAuditPayload = {
      featureId: F18_FEATURE_ID,
      ownerId: F18_OWNER_ID,
      contract: F18_CONTRACT,
      vaultKeyId: input.vaultKeyId,
      envelopeId: envelope.id,
      keyVersion: input.keyVersion,
      algorithm: sealed.algorithm,
      aadSha256: sealed.aadSha256,
      allowedSubjects: [...input.allowedSubjects],
      actorId,
      degraded,
      zeroKnowledge: true,
    };

    const status = degraded ? "degraded_fallback" : "sealed";
    const createOutcome = await this.repo.create({
      tenantId,
      idempotencyKey,
      status,
      payload: auditPayload as unknown as Record<string, unknown>,
    });

    const row: FeatureStateRow =
      "row" in (createOutcome as unknown as Record<string, unknown>)
        ? (createOutcome as unknown as { row: FeatureStateRow }).row
        : (createOutcome as unknown as FeatureStateRow);

    const deduplicated = Boolean(
      (createOutcome as unknown as Record<string, unknown>).deduplicated ??
      false,
    );

    const event = buildCloudEvent({
      type: F18_CLOUD_EVENT_TYPE,
      source: `atelier/${F18_FEATURE_ID.toLowerCase()}`,
      subject: row.id,
      data: {
        tenantId,
        actorId,
        featureId: F18_FEATURE_ID,
        contract: F18_CONTRACT,
        vaultKeyId: input.vaultKeyId,
        envelopeId: envelope.id,
        keyVersion: input.keyVersion,
        aadSha256: sealed.aadSha256,
        status,
        degraded,
        deduplicated,
      },
    });

    await this.recordUsage({
      tenantId,
      actorId,
      operation: degraded ? "vault.seal.degraded" : "vault.seal",
      units: 1,
      metadata: {
        recordId: row.id,
        envelopeId: envelope.id,
        vaultKeyId: input.vaultKeyId,
        keyVersion: input.keyVersion,
      },
    });

    const latencyMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    return {
      row,
      envelope,
      deduplicated,
      degraded,
      event,
      latencyMs,
    };
  }

  async unseal(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: E2eeVaultUnsealInput;
  }): Promise<UnsealVaultResult> {
    const { tenantId, actorId, id, input } = params;

    const row = await this.repo.findById(tenantId, id);
    if (!row || row.status === "revoked") {
      throw new VaultCryptoError(
        "ENVELOPE_NOT_FOUND",
        `Vault audit record ${id} not found or revoked for tenant ${tenantId}`,
      );
    }

    const payload = parseAuditPayload(row);
    const rebac = evaluateRebacVaultAccess(
      payload.allowedSubjects,
      input.subject,
    );

    if (!rebac.allowed) {
      await this.recordUsage({
        tenantId,
        actorId,
        operation: "vault.unseal.denied",
        units: 1,
        metadata: {
          recordId: id,
          envelopeId: input.envelopeId,
          subject: input.subject,
          rebacLatencyMs: rebac.latencyMs,
        },
      });
      throw new VaultCryptoError(
        "REBAC_DENIED",
        `Subject ${input.subject} denied access to vault record ${id}`,
      );
    }

    const envelope = await this.vaultEnvelopes.findById(
      tenantId,
      input.envelopeId,
    );
    if (!envelope) {
      throw new VaultCryptoError(
        "ENVELOPE_NOT_FOUND",
        `Vault envelope ${input.envelopeId} not found for tenant ${tenantId}`,
      );
    }

    const plaintext = unsealVaultEnvelope({
      tenantId,
      vaultKeyId: envelope.vaultKeyId,
      keyVersion: envelope.keyVersion ?? payload.keyVersion,
      ivBase64: envelope.ivBase64,
      authTagBase64: envelope.authTagBase64,
      ciphertextBase64: envelope.ciphertextBase64,
      aadSha256: envelope.aadSha256,
      passphrase: input.clientPassphrase,
    });

    await this.recordUsage({
      tenantId,
      actorId,
      operation: "vault.unseal",
      units: 1,
      metadata: {
        recordId: id,
        envelopeId: envelope.id,
        vaultKeyId: envelope.vaultKeyId,
        subject: input.subject,
        rebacLatencyMs: rebac.latencyMs,
      },
    });

    return {
      plaintext,
      envelopeId: envelope.id,
      vaultKeyId: envelope.vaultKeyId,
      rebacLatencyMs: rebac.latencyMs,
    };
  }

  async listEnvelopes(
    tenantId: string,
    limit?: number,
  ): Promise<VaultEnvelopeRow[]> {
    return this.vaultEnvelopes.listByTenant(tenantId, limit);
  }

  async list(tenantId: string): Promise<FeatureStateRow[]> {
    return this.repo.listByTenant(tenantId);
  }

  async getById(tenantId: string, id: string): Promise<FeatureStateRow | null> {
    return this.repo.findById(tenantId, id);
  }

  async findOwnerTenantById(id: string): Promise<string | null> {
    return this.repo.findOwnerTenantById(id);
  }

  async update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: E2eeVaultPatchInput;
  }): Promise<FeatureStateRow | null> {
    const { tenantId, actorId, id, input } = params;
    const existing = await this.repo.findById(tenantId, id);
    if (!existing) {
      throw new VaultCryptoError(
        "ENVELOPE_NOT_FOUND",
        `Vault audit record ${id} not found for tenant ${tenantId}`,
      );
    }

    const currentPayload = parseAuditPayload(existing);
    const nextPayload: VaultAuditPayload = {
      ...currentPayload,
      allowedSubjects: input.allowedSubjects
        ? [...input.allowedSubjects]
        : currentPayload.allowedSubjects,
      degraded:
        input.status === "degraded_fallback" ? true : currentPayload.degraded,
      updatedBy: actorId,
    };

    const nextStatus = input.status ?? existing.status;
    return this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: nextStatus,
      payload: nextPayload as unknown as Record<string, unknown>,
    });
  }

  async softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
  }): Promise<{ deleted: boolean; envelopeRevoked: boolean }> {
    const { tenantId, actorId, id } = params;
    const existing = await this.repo.findById(tenantId, id);
    let envelopeRevoked = false;

    if (existing) {
      const payload = parseAuditPayload(existing);
      if (payload.envelopeId) {
        await this.vaultEnvelopes.revokeEnvelope(tenantId, payload.envelopeId);
        envelopeRevoked = true;
      }
    }

    await this.repo.softDelete({ tenantId, id });
    await this.recordUsage({
      tenantId,
      actorId,
      operation: "vault.delete",
      units: 1,
      metadata: { recordId: id, envelopeRevoked },
    });

    return { deleted: Boolean(existing), envelopeRevoked };
  }

  async streamSse(tenantId: string, id: string): Promise<string> {
    const row = await this.repo.findById(tenantId, id);
    if (!row) {
      return formatSseStream([
        {
          id: `${id}:missing`,
          event: "vault.not_found",
          data: JSON.stringify({ tenantId, id, featureId: F18_FEATURE_ID }),
        },
      ]);
    }

    const payload = parseAuditPayload(row);
    const event = buildCloudEvent({
      type: F18_CLOUD_EVENT_TYPE,
      source: `atelier/${F18_FEATURE_ID.toLowerCase()}`,
      subject: row.id,
      data: {
        tenantId,
        featureId: F18_FEATURE_ID,
        contract: F18_CONTRACT,
        status: row.status,
        version: row.version,
        vaultKeyId: payload.vaultKeyId,
        envelopeId: payload.envelopeId,
        degraded: payload.degraded,
      },
    });

    return formatSseStream([
      {
        id: row.id,
        event: F18_CLOUD_EVENT_TYPE,
        data: JSON.stringify(event),
      },
    ]);
  }
}
