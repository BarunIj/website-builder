import * as schema from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  type FeatureStateRow,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  renderSovereignHelmBundle,
  type SovereignManifestArtifact,
} from "./air_gapped_sovereign_docker_helm_bundle_adapter";
import {
  F31_CLOUD_EVENT_TYPE,
  F31_CONTRACT,
  F31_FEATURE_ID,
  ReconcileBundleSchema,
  SovereignBundleCreateSchema,
  SovereignBundlePatchSchema,
} from "./air_gapped_sovereign_docker_helm_bundle_schema";

export interface CreateBundleResult {
  row: FeatureStateRow;
  deduplicated: boolean;
  artifact: SovereignManifestArtifact;
  event: CloudEventEnvelope<unknown>;
}

export interface ReconcileBundleResult {
  bundleId: string;
  targetNamespace: string;
  reconciled: boolean;
  artifact: SovereignManifestArtifact;
  event: CloudEventEnvelope<unknown>;
}

export class SovereignBundleService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly breaker: TenantCircuitBreaker;
  private readonly signingSecret: string;

  constructor(
    db: ProdDb,
    opts?: { signingSecret?: string; nowMs?: () => number },
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      schema.websiteBuilderDeploymentReleaseMetaF31,
    );
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, opts?.nowMs);
    this.signingSecret =
      opts?.signingSecret ??
      process.env.SOVEREIGN_BUNDLE_SIGNING_SECRET ??
      "sovereign-bundle-dev-secret-change-in-prod";
  }

  createBundle(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: unknown,
  ): CreateBundleResult {
    const parsed = SovereignBundleCreateSchema.parse(rawInput);
    const artifact = renderSovereignHelmBundle(parsed, this.signingSecret);
    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey,
      status: "active",
      payload: { ...parsed, actorId, artifact },
    });
    this.breaker.recordSuccess(tenantId);

    const event = buildCloudEvent({
      type: F31_CLOUD_EVENT_TYPE,
      source: `urn:atelier:${F31_FEATURE_ID}:${tenantId}`,
      subject: row.id,
      data: {
        featureId: F31_FEATURE_ID,
        contract: F31_CONTRACT,
        bundleId: row.id,
        releaseName: parsed.releaseName,
        bundleSha256: artifact.bundleSha256,
        withinSla: artifact.withinSla,
        deduplicated,
      },
    });

    return { row, deduplicated, artifact, event };
  }

  listBundles(tenantId: string): FeatureStateRow[] {
    return this.repo.listByTenant(tenantId);
  }

  getBundle(tenantId: string, id: string): FeatureStateRow | null {
    return this.repo.findById(tenantId, id);
  }

  updateBundle(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): FeatureStateRow | null {
    const parsed = SovereignBundlePatchSchema.parse(rawInput);
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return null;
    const prevPayload = JSON.parse(existing.payloadJson) as Record<
      string,
      unknown
    >;
    const nextPayload = {
      ...prevPayload,
      updatedBy: actorId,
      ...(parsed.replicas !== undefined ? { replicas: parsed.replicas } : {}),
      ...(parsed.chartVersion !== undefined
        ? { chartVersion: parsed.chartVersion }
        : {}),
    };
    return this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: nextPayload,
    });
  }

  softDeleteBundle(
    tenantId: string,
    actorId: string,
    id: string,
  ): { deleted: boolean; actorId: string } {
    const deleted = this.repo.softDelete({ tenantId, id });
    return { deleted, actorId };
  }

  reconcileBundle(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
  ): ReconcileBundleResult | null {
    const parsed = ReconcileBundleSchema.parse(rawInput);
    const existing = this.repo.findById(tenantId, parsed.bundleId);
    if (!existing) return null;
    const prev = JSON.parse(existing.payloadJson) as {
      releaseName: string;
      chartVersion: string;
      registryMirror: string;
      airGapped: boolean;
      replicas: number;
      images: Array<{ name: string; tag: string; digestSha256: string }>;
      enableTlsSecretRef: boolean;
    };

    const degraded = this.breaker.isOpen(tenantId);
    const artifact = renderSovereignHelmBundle(
      prev,
      this.signingSecret,
      parsed.observedColdBootMs,
    );
    this.breaker.recordSuccess(tenantId);

    const event = buildCloudEvent({
      type: F31_CLOUD_EVENT_TYPE,
      source: `urn:atelier:${F31_FEATURE_ID}:${tenantId}`,
      subject: parsed.bundleId,
      data: {
        action: "gitops_reconcile",
        actorId,
        targetNamespace: parsed.targetNamespace,
        bundleSha256: artifact.bundleSha256,
        estimatedColdBootMs: artifact.estimatedColdBootMs,
        withinSla: artifact.withinSla,
        degraded,
      },
    });

    return {
      bundleId: parsed.bundleId,
      targetNamespace: parsed.targetNamespace,
      reconciled: true,
      artifact,
      event,
    };
  }
}
