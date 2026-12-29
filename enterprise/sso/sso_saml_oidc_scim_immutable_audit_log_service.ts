import { performance } from "node:perf_hooks";
import { websiteBuilderEnterpriseScimSyncF27 } from "../../src/db/prod_schema";
import {
  DrizzleEnterpriseAuditChainRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  type EnterpriseAuditChainRow,
  type FeatureStateRow,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  TenantCircuitBreaker,
  buildCloudEvent,
  formatSseStream,
  type CloudEventEnvelope,
} from "../../src/server/prod/runtime_primitives";
import {
  mapScimGroupsToRebacTuples,
  signSsoAssertion,
  verifyImmutableAuditChain,
  verifySsoAssertion,
  type AuditChainVerificationResult,
  type ScimRebacMappingResult,
} from "./sso_saml_oidc_scim_immutable_audit_log_adapter";
import {
  CLOUD_EVENT_TYPE,
  CONTRACT_ID,
  FEATURE_ID,
  GRPC_CONTRACT,
  ScimSyncEventSchema,
  SsoProviderCreateSchema,
  SsoProviderPatchSchema,
  type RebacRole,
  type ScimSyncEventInput,
  type SsoProviderCreate,
  type SsoProviderCreateInput,
  type SsoProviderPatchInput,
} from "./sso_saml_oidc_scim_immutable_audit_log_schema";

export interface EnterpriseSsoScimAuditServiceOptions {
  db: ProdDb;
  assertionSecret?: string;
  circuitBreaker?: TenantCircuitBreaker;
}

export interface CreateProviderResult {
  row: FeatureStateRow;
  deduplicated: boolean;
  event: CloudEventEnvelope<{
    featureId: typeof FEATURE_ID;
    contractId: typeof CONTRACT_ID;
    grpcContract: typeof GRPC_CONTRACT;
    providerId: string;
    tenantId: string;
    providerType: SsoProviderCreate["providerType"];
    deduplicated: boolean;
  }>;
}

export interface SyncScimEventResult {
  mapping: ScimRebacMappingResult;
  auditEntry: EnterpriseAuditChainRow;
  durationMs: number;
  event: CloudEventEnvelope<{
    featureId: typeof FEATURE_ID;
    contractId: typeof CONTRACT_ID;
    grpcContract: typeof GRPC_CONTRACT;
    tenantId: string;
    providerId: string | null;
    operation: string;
    externalUserId: string;
    tupleCount: number;
    syncDigest: string;
    auditSeqNum: number;
    auditEntryHash: string;
  }>;
}

function parseProviderPayload(row: FeatureStateRow): SsoProviderCreate {
  return SsoProviderCreateSchema.parse(JSON.parse(row.payloadJson));
}

export class EnterpriseSsoScimAuditService {
  private readonly stateRepo: DrizzleFeatureStateRepository;
  private readonly auditRepo: DrizzleEnterpriseAuditChainRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly assertionSecret: string;

  constructor(options: EnterpriseSsoScimAuditServiceOptions) {
    this.stateRepo = new DrizzleFeatureStateRepository(
      options.db,
      websiteBuilderEnterpriseScimSyncF27,
    );
    this.auditRepo = new DrizzleEnterpriseAuditChainRepository(options.db);
    this.usageRepo = new DrizzleUsageLedgerRepository(options.db);
    this.circuitBreaker = options.circuitBreaker ?? new TenantCircuitBreaker();
    this.assertionSecret =
      options.assertionSecret ?? "r36-f27-default-assertion-secret";
  }

  private assertCircuitClosed(tenantId: string): void {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error(
        `Circuit breaker open for tenant ${tenantId} on feature ${FEATURE_ID}.`,
      );
    }
  }

  createProvider(params: {
    tenantId: string;
    actorId?: string;
    idempotencyKey: string;
    input: SsoProviderCreateInput;
    nowMs?: number;
  }): CreateProviderResult {
    this.assertCircuitClosed(params.tenantId);
    const started = performance.now();
    try {
      const parsed = SsoProviderCreateSchema.parse(params.input);
      const { row, deduplicated } = this.stateRepo.create({
        tenantId: params.tenantId,
        idempotencyKey: params.idempotencyKey,
        status: "active",
        payload: parsed,
        nowMs: params.nowMs,
      });

      const latencyMs = Math.max(0, Math.round(performance.now() - started));
      this.usageRepo.record({
        tenantId: params.tenantId,
        actorId: params.actorId ?? "system",
        featureId: FEATURE_ID,
        operation: "provider.create",
        units: deduplicated ? 0 : 1,
        latencyMs,
        statusCode: deduplicated ? 200 : 201,
        nowMs: params.nowMs,
      });

      this.circuitBreaker.recordSuccess(params.tenantId);

      const event = buildCloudEvent({
        type: CLOUD_EVENT_TYPE,
        source: `/enterprise/sso/${params.tenantId}`,
        subject: `sso_provider:${row.id}`,
        data: {
          featureId: FEATURE_ID,
          contractId: CONTRACT_ID,
          grpcContract: GRPC_CONTRACT,
          providerId: row.id,
          tenantId: params.tenantId,
          providerType: parsed.providerType,
          deduplicated,
        },
        nowMs: params.nowMs,
      });

      return { row, deduplicated, event };
    } catch (error) {
      this.circuitBreaker.recordFailure(params.tenantId);
      throw error;
    }
  }

  getProvider(tenantId: string, id: string): FeatureStateRow | null {
    return this.stateRepo.findById(tenantId, id);
  }

  listProviders(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.stateRepo.listByTenant(tenantId, limit);
  }

  updateProvider(params: {
    tenantId: string;
    actorId?: string;
    id: string;
    input: SsoProviderPatchInput;
    nowMs?: number;
  }): FeatureStateRow | null {
    this.assertCircuitClosed(params.tenantId);
    const started = performance.now();
    try {
      const patch = SsoProviderPatchSchema.parse(params.input);
      const current = this.stateRepo.findById(params.tenantId, params.id);
      if (!current) {
        return null;
      }
      if (current.version !== patch.expectedVersion) {
        throw new OptimisticLockError(patch.expectedVersion, current.version);
      }

      const existingPayload = parseProviderPayload(current);
      const nextPayload: SsoProviderCreate = {
        ...existingPayload,
        scimEnabled: patch.scimEnabled ?? existingPayload.scimEnabled,
        groupRoleMap: patch.groupRoleMap ?? existingPayload.groupRoleMap,
      };

      const updated = this.stateRepo.updateWithOptimisticLock({
        tenantId: params.tenantId,
        id: params.id,
        expectedVersion: patch.expectedVersion,
        status: patch.status,
        payload: nextPayload,
        nowMs: params.nowMs,
      });

      const latencyMs = Math.max(0, Math.round(performance.now() - started));
      this.usageRepo.record({
        tenantId: params.tenantId,
        actorId: params.actorId ?? "system",
        featureId: FEATURE_ID,
        operation: "provider.update",
        units: 1,
        latencyMs,
        statusCode: 200,
        nowMs: params.nowMs,
      });

      this.circuitBreaker.recordSuccess(params.tenantId);
      return updated;
    } catch (error) {
      if (!(error instanceof OptimisticLockError)) {
        this.circuitBreaker.recordFailure(params.tenantId);
      }
      throw error;
    }
  }

  softDeleteProvider(params: {
    tenantId: string;
    actorId?: string;
    id: string;
    nowMs?: number;
  }): { deleted: boolean } {
    this.assertCircuitClosed(params.tenantId);
    const started = performance.now();
    const deleted = this.stateRepo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
      nowMs: params.nowMs,
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    this.usageRepo.record({
      tenantId: params.tenantId,
      actorId: params.actorId ?? "system",
      featureId: FEATURE_ID,
      operation: "provider.delete",
      units: deleted ? 1 : 0,
      latencyMs,
      statusCode: deleted ? 200 : 404,
      nowMs: params.nowMs,
    });
    this.circuitBreaker.recordSuccess(params.tenantId);
    return { deleted };
  }

  syncScimEvent(params: {
    tenantId: string;
    actorId?: string;
    providerId?: string;
    groupRoleMap?: Readonly<Record<string, RebacRole>>;
    input: ScimSyncEventInput;
    nowMs?: number;
  }): SyncScimEventResult {
    this.assertCircuitClosed(params.tenantId);
    const started = performance.now();
    try {
      const parsed = ScimSyncEventSchema.parse(params.input);

      let effectiveRoleMap: Readonly<Record<string, RebacRole>> =
        params.groupRoleMap ?? {};
      if (params.providerId) {
        const provider = this.stateRepo.findById(
          params.tenantId,
          params.providerId,
        );
        if (!provider) {
          throw new Error(
            `SSO provider ${params.providerId} not found for tenant ${params.tenantId}.`,
          );
        }
        const providerPayload = parseProviderPayload(provider);
        effectiveRoleMap = providerPayload.groupRoleMap;
      }

      const isActive =
        parsed.operation === "user.deprovision" ? false : parsed.active;

      const mapping = mapScimGroupsToRebacTuples(
        params.tenantId,
        parsed.externalUserId,
        parsed.groups,
        effectiveRoleMap,
        isActive,
      );

      const auditEntry = this.auditRepo.append({
        tenantId: params.tenantId,
        actorId: params.actorId ?? "scim-sync",
        action: `scim.${parsed.operation}`,
        resource: params.providerId
          ? `sso_provider:${params.providerId}`
          : `user:${parsed.externalUserId}`,
        payload: {
          externalUserId: parsed.externalUserId,
          email: parsed.email,
          groups: parsed.groups,
          active: isActive,
          tupleCount: mapping.tuples.length,
          syncDigest: mapping.syncDigest,
        },
        nowMs: params.nowMs,
      });

      const durationMs = performance.now() - started;
      this.usageRepo.record({
        tenantId: params.tenantId,
        actorId: params.actorId ?? "scim-sync",
        featureId: FEATURE_ID,
        operation: `scim.${parsed.operation}`,
        units: Math.max(1, mapping.tuples.length),
        latencyMs: Math.max(0, Math.round(durationMs)),
        statusCode: 200,
        nowMs: params.nowMs,
      });

      this.circuitBreaker.recordSuccess(params.tenantId);

      const event = buildCloudEvent({
        type: CLOUD_EVENT_TYPE,
        source: `/enterprise/sso/${params.tenantId}`,
        subject: `scim_user:${parsed.externalUserId}`,
        data: {
          featureId: FEATURE_ID,
          contractId: CONTRACT_ID,
          grpcContract: GRPC_CONTRACT,
          tenantId: params.tenantId,
          providerId: params.providerId ?? null,
          operation: parsed.operation,
          externalUserId: parsed.externalUserId,
          tupleCount: mapping.tuples.length,
          syncDigest: mapping.syncDigest,
          auditSeqNum: auditEntry.seqNum,
          auditEntryHash: auditEntry.entryHash,
        },
        nowMs: params.nowMs,
      });

      return { mapping, auditEntry, durationMs, event };
    } catch (error) {
      this.circuitBreaker.recordFailure(params.tenantId);
      throw error;
    }
  }

  verifyAuditChain(tenantId: string): AuditChainVerificationResult {
    const chain = this.auditRepo.listChain(tenantId);
    return verifyImmutableAuditChain(chain);
  }

  listAuditChain(tenantId: string, limit = 500): EnterpriseAuditChainRow[] {
    return this.auditRepo.listChain(tenantId, limit);
  }

  signAssertion(payload: string): string {
    return signSsoAssertion(payload, this.assertionSecret);
  }

  verifyAssertion(payload: string, signatureHex: string): boolean {
    return verifySsoAssertion(payload, signatureHex, this.assertionSecret);
  }

  streamSse(tenantId: string, id: string): string {
    const provider = this.stateRepo.findById(tenantId, id);
    const events: Array<{ event: string; id?: string; data: unknown }> = [];

    if (!provider) {
      return formatSseStream([
        {
          event: "error",
          data: {
            featureId: FEATURE_ID,
            contractId: CONTRACT_ID,
            tenantId,
            providerId: id,
            message: "SSO provider not found",
          },
        },
      ]);
    }

    const auditEntries = this.auditRepo
      .listChain(tenantId)
      .filter((entry) => entry.resource === `sso_provider:${id}`);

    const snapshotEvent = buildCloudEvent({
      type: CLOUD_EVENT_TYPE,
      source: `/enterprise/sso/${tenantId}`,
      subject: `sso_provider:${provider.id}`,
      data: {
        providerId: provider.id,
        status: provider.status,
        version: provider.version,
        auditCount: auditEntries.length,
        auditChainValid: verifyImmutableAuditChain(
          this.auditRepo.listChain(tenantId),
        ).valid,
      },
    });

    events.push({
      id: snapshotEvent.id,
      event: CLOUD_EVENT_TYPE,
      data: snapshotEvent,
    });

    for (const entry of auditEntries) {
      events.push({
        id: entry.id,
        event: "audit.entry",
        data: {
          seqNum: entry.seqNum,
          action: entry.action,
          resource: entry.resource,
          entryHash: entry.entryHash,
          prevHash: entry.prevHash,
        },
      });
    }

    return formatSseStream(events);
  }
}
