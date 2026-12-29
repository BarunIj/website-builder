import * as schema from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleFederationGrantRepository,
  OptimisticLockError,
  type FeatureStateRow,
  type FeatureStateTable,
  type FederationGrantRow,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  TenantCircuitBreaker,
  buildCloudEvent,
  type CloudEventEnvelope,
} from "../../src/server/prod/runtime_primitives";
import {
  computeGrantSha256,
  negotiateCapabilityIntersection,
  signFederationGrantToken,
  verifyFederationGrantToken,
  type FederationGrantTokenPayload,
  type VerifyFederationGrantTokenResult,
} from "./cross_org_federated_sharing_data_marketplace_adapter";
import {
  F37_CLOUD_EVENT_TYPE,
  F37_CONTRACT,
  F37_FEATURE_ID,
  FederationLinkCreateSchema,
  FederationLinkPatchSchema,
  NegotiateCapabilitySchema,
  type FederationCapability,
  type FederationLinkCreate,
  type FederationLinkCreateInput,
  type FederationLinkPatchInput,
  type NegotiateCapabilityInput,
} from "./cross_org_federated_sharing_data_marketplace_schema";

export interface CrossOrgFederationServiceOptions {
  db: ProdDb;
  signingSecret?: string;
  circuitBreaker?: TenantCircuitBreaker;
}

export interface CreateFederationLinkResult {
  row: FeatureStateRow;
  deduplicated: boolean;
  event: CloudEventEnvelope<{
    featureId: typeof F37_FEATURE_ID;
    contract: typeof F37_CONTRACT;
    linkId: string;
    actorId: string;
    peerOrgId: string;
    dataResidency: string;
    deduplicated: boolean;
  }>;
}

export interface NegotiateCapabilitiesResult {
  linkId: string;
  grantedCapabilities: FederationCapability[];
  token: string;
  negotiationMs: number;
  withinSla: boolean;
  grants: FederationGrantRow[];
}

function parseLinkPayload(row: FeatureStateRow): FederationLinkCreate {
  return FederationLinkCreateSchema.parse(JSON.parse(row.payloadJson));
}

export class CrossOrgFederationService {
  private readonly linkRepo: DrizzleFeatureStateRepository;
  private readonly grantRepo: DrizzleFederationGrantRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly signingSecret: string;

  constructor(params: CrossOrgFederationServiceOptions) {
    this.linkRepo = new DrizzleFeatureStateRepository(
      params.db,
      schema.websiteBuilderEcosystemFederationLinksF37 as unknown as FeatureStateTable,
    );
    this.grantRepo = new DrizzleFederationGrantRepository(params.db);
    this.circuitBreaker =
      params.circuitBreaker ?? new TenantCircuitBreaker(5, 30_000, 30_000);
    this.signingSecret =
      params.signingSecret ?? "r36-f37-default-signing-secret";
  }

  private assertCircuitClosed(tenantId: string): void {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error(
        `Circuit breaker open for tenant ${tenantId} on feature ${F37_FEATURE_ID}.`,
      );
    }
  }

  createLink(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: FederationLinkCreateInput,
  ): CreateFederationLinkResult {
    this.assertCircuitClosed(tenantId);
    try {
      const parsed = FederationLinkCreateSchema.parse(rawInput);
      const { row, deduplicated } = this.linkRepo.create({
        tenantId,
        idempotencyKey,
        status: "active",
        payload: parsed,
      });

      this.circuitBreaker.recordSuccess(tenantId);

      const event = buildCloudEvent({
        type: F37_CLOUD_EVENT_TYPE,
        source: `/enterprise/federation/${tenantId}`,
        subject: `federation_link:${row.id}`,
        data: {
          featureId: F37_FEATURE_ID,
          contract: F37_CONTRACT,
          linkId: row.id,
          actorId,
          peerOrgId: parsed.peerOrgId,
          dataResidency: parsed.dataResidency,
          deduplicated,
        },
      });

      return { row, deduplicated, event };
    } catch (error) {
      this.circuitBreaker.recordFailure(tenantId);
      throw error;
    }
  }

  listLinks(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.linkRepo.listByTenant(tenantId, limit);
  }

  getLink(tenantId: string, id: string): FeatureStateRow | null {
    return this.linkRepo.findById(tenantId, id);
  }

  updateLink(
    tenantId: string,
    _actorId: string,
    id: string,
    rawInput: FederationLinkPatchInput,
  ): FeatureStateRow | null {
    this.assertCircuitClosed(tenantId);
    try {
      const patch = FederationLinkPatchSchema.parse(rawInput);
      const current = this.linkRepo.findById(tenantId, id);
      if (!current) {
        return null;
      }
      if (current.version !== patch.expectedVersion) {
        throw new OptimisticLockError(patch.expectedVersion, current.version);
      }

      const updated = this.linkRepo.updateWithOptimisticLock({
        tenantId,
        id,
        expectedVersion: patch.expectedVersion,
        status: patch.status,
        payload: parseLinkPayload(current),
      });

      this.circuitBreaker.recordSuccess(tenantId);
      return updated;
    } catch (error) {
      if (!(error instanceof OptimisticLockError)) {
        this.circuitBreaker.recordFailure(tenantId);
      }
      throw error;
    }
  }

  softDeleteLink(
    tenantId: string,
    _actorId: string,
    id: string,
  ): { deleted: boolean } {
    this.assertCircuitClosed(tenantId);
    try {
      const deleted = this.linkRepo.softDelete({ tenantId, id });
      this.circuitBreaker.recordSuccess(tenantId);
      return { deleted };
    } catch (error) {
      this.circuitBreaker.recordFailure(tenantId);
      throw error;
    }
  }

  negotiateCapabilities(
    tenantId: string,
    actorId: string,
    rawInput: NegotiateCapabilityInput,
  ): NegotiateCapabilitiesResult {
    this.assertCircuitClosed(tenantId);
    try {
      const parsed = NegotiateCapabilitySchema.parse(rawInput);
      const link = this.linkRepo.findById(tenantId, parsed.linkId);
      if (!link) {
        throw new Error(
          `Federation link ${parsed.linkId} not found for tenant ${tenantId}.`,
        );
      }
      if (link.status !== "active") {
        throw new Error(
          `Federation link ${parsed.linkId} is ${link.status} and cannot negotiate capabilities.`,
        );
      }

      const linkPayload = parseLinkPayload(link);
      const negotiation = negotiateCapabilityIntersection(
        linkPayload.sharedCapabilities,
        parsed.requestedCapabilities,
      );

      const issuedAt = Date.now();
      const expiresAt = issuedAt + parsed.ttlSeconds * 1000;
      const grants: FederationGrantRow[] = [];

      for (const capability of negotiation.grantedCapabilities) {
        const grantSha256 = computeGrantSha256({
          tenantId,
          linkId: link.id,
          peerOrgId: linkPayload.peerOrgId,
          actorId,
          capability,
          issuedAt,
          expiresAt,
        });
        const grantRow = this.grantRepo.grant({
          tenantId,
          linkId: link.id,
          peerOrgId: linkPayload.peerOrgId,
          capability,
          expiresAt,
          grantSha256,
          nowMs: issuedAt,
        });
        grants.push(grantRow);
      }

      const tokenDigest = computeGrantSha256({
        tenantId,
        linkId: link.id,
        peerOrgId: linkPayload.peerOrgId,
        actorId,
        grantedCapabilities: negotiation.grantedCapabilities,
        issuedAt,
        expiresAt,
      });

      const tokenPayload: FederationGrantTokenPayload = {
        tenantId,
        linkId: link.id,
        peerOrgId: linkPayload.peerOrgId,
        actorId,
        grantedCapabilities: negotiation.grantedCapabilities,
        issuedAt,
        expiresAt,
        grantSha256: tokenDigest,
      };
      const token = signFederationGrantToken(tokenPayload, this.signingSecret);

      this.circuitBreaker.recordSuccess(tenantId);

      return {
        linkId: link.id,
        grantedCapabilities: negotiation.grantedCapabilities,
        token,
        negotiationMs: negotiation.negotiationMs,
        withinSla: negotiation.withinSla,
        grants,
      };
    } catch (error) {
      this.circuitBreaker.recordFailure(tenantId);
      throw error;
    }
  }

  listGrants(
    tenantId: string,
    linkId: string,
    limit = 200,
  ): FederationGrantRow[] {
    return this.grantRepo.listByLink(tenantId, linkId, limit);
  }

  verifyGrantToken(
    token: string,
    nowMs: number = Date.now(),
  ): VerifyFederationGrantTokenResult {
    return verifyFederationGrantToken(token, this.signingSecret, nowMs);
  }
}
