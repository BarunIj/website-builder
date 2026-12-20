import { websiteBuilderDockerK8sExportF70 } from "../../src/db/prod_schema";
import {
  type DockerK8sExportBundleRow,
  DrizzleDockerK8sExportBundleRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type FeatureRecord,
  type FeatureStateTable,
  OptimisticLockError,
  type ProdDb,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  DOCKER_K8S_EXPORT_FEATURE_ID,
  DockerK8sExportServiceError,
  buildCycloneDxSbom,
  buildDockerfile,
  buildHelmChartYaml,
  buildHelmValuesYaml,
  computeBundleSha256,
  normalizeDependencies,
  sanitizeSlug,
  selectPinnedBaseImage,
  type CreateDockerK8sExportInput,
  type DockerK8sExportPayload,
  type GenerateBundleInput,
  type GeneratedExportBundleResult,
  type UpdateDockerK8sExportInput,
} from "./docker_k8s_export_contracts";

export interface DockerK8sExportServiceOptions {
  nowMs?: () => number;
  circuitBreaker?: TenantCircuitBreaker;
}

export class DockerK8sExportService {
  private readonly stateRepo: DrizzleFeatureStateRepository;
  private readonly bundleRepo: DrizzleDockerK8sExportBundleRepository;
  private readonly ledgerRepo: DrizzleUsageLedgerRepository;
  private readonly nowMs: () => number;
  private readonly circuitBreaker: TenantCircuitBreaker;

  constructor(db: ProdDb, options: DockerK8sExportServiceOptions = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.stateRepo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderDockerK8sExportF70 as unknown as FeatureStateTable,
    );
    this.bundleRepo = new DrizzleDockerK8sExportBundleRepository(db);
    this.ledgerRepo = new DrizzleUsageLedgerRepository(db);
    this.circuitBreaker =
      options.circuitBreaker ??
      new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  private assertCircuitClosed(tenantId: string): void {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new DockerK8sExportServiceError(
        "CIRCUIT_OPEN",
        `Export circuit breaker is open for tenant ${tenantId}.`,
        503,
      );
    }
  }

  private recordUsage(params: {
    tenantId: string;
    actorId: string;
    operation: string;
    units?: number;
    startedAtMs: number;
    statusCode: number;
  }): void {
    const endMs = this.nowMs();
    this.ledgerRepo.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: DOCKER_K8S_EXPORT_FEATURE_ID,
      operation: params.operation,
      units: params.units ?? 1,
      latencyMs: Math.max(0, endMs - params.startedAtMs),
      statusCode: params.statusCode,
      nowMs: endMs,
    });
  }

  createExport(
    tenantId: string,
    actorId: string,
    input: CreateDockerK8sExportInput,
  ): { record: FeatureRecord<DockerK8sExportPayload>; replayed: boolean } {
    const startedAtMs = this.nowMs();
    this.assertCircuitClosed(tenantId);

    const idempotencyKey = input.idempotencyKey?.trim();
    const name = input.name?.trim();
    const appName = sanitizeSlug(input.appName ?? "");
    if (!idempotencyKey || !name || !appName) {
      this.circuitBreaker.recordFailure(tenantId);
      this.recordUsage({
        tenantId,
        actorId,
        operation: "create_export",
        startedAtMs,
        statusCode: 400,
      });
      throw new DockerK8sExportServiceError(
        "INVALID_INPUT",
        "idempotencyKey, name, and valid appName are required.",
        400,
      );
    }

    const dependencies = normalizeDependencies(input.dependencies ?? []);
    const { family, baseImage, nativeDependencies } = selectPinnedBaseImage(
      dependencies,
      input.preferredFamily,
    );

    const payload: DockerK8sExportPayload = {
      name,
      appName,
      imageRepository: input.imageRepository?.trim() || `local/${appName}`,
      imageTag: input.imageTag?.trim() || "1.0.0",
      port: input.port ?? 3000,
      replicas: input.replicas ?? 2,
      dependencies,
      nativeDependencies,
      baseImageFamily: family,
      baseImage,
      includeHelm: input.includeHelm ?? true,
      includeSbom: input.includeSbom ?? true,
      vendorPhoneHome: false,
      lastBundleSha256: null,
      bundleCount: 0,
    };

    try {
      const { row, deduplicated } = this.stateRepo.create({
        tenantId,
        idempotencyKey,
        status: "draft",
        payload,
        nowMs: startedAtMs,
      });
      this.circuitBreaker.recordSuccess(tenantId);
      this.recordUsage({
        tenantId,
        actorId,
        operation: deduplicated ? "create_export_replay" : "create_export",
        startedAtMs,
        statusCode: deduplicated ? 200 : 201,
      });
      return {
        record: toFeatureRecord<DockerK8sExportPayload>(row),
        replayed: deduplicated,
      };
    } catch (error) {
      this.circuitBreaker.recordFailure(tenantId);
      this.recordUsage({
        tenantId,
        actorId,
        operation: "create_export",
        startedAtMs,
        statusCode: 500,
      });
      throw error;
    }
  }

  getExport(
    tenantId: string,
    id: string,
  ): FeatureRecord<DockerK8sExportPayload> | null {
    const row = this.stateRepo.findById(tenantId, id);
    return row ? toFeatureRecord<DockerK8sExportPayload>(row) : null;
  }

  listExports(
    tenantId: string,
    limit = 50,
  ): FeatureRecord<DockerK8sExportPayload>[] {
    return this.stateRepo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<DockerK8sExportPayload>(row));
  }

  updateExport(
    tenantId: string,
    actorId: string,
    id: string,
    input: UpdateDockerK8sExportInput,
  ): FeatureRecord<DockerK8sExportPayload> {
    const startedAtMs = this.nowMs();
    this.assertCircuitClosed(tenantId);

    const existing = this.stateRepo.findById(tenantId, id);
    if (!existing) {
      this.recordUsage({
        tenantId,
        actorId,
        operation: "update_export",
        startedAtMs,
        statusCode: 404,
      });
      throw new DockerK8sExportServiceError(
        "NOT_FOUND",
        `Export ${id} not found for tenant ${tenantId}.`,
        404,
      );
    }

    const current = toFeatureRecord<DockerK8sExportPayload>(existing).payload;
    const nextDeps = input.dependencies
      ? normalizeDependencies(input.dependencies)
      : current.dependencies;
    const { family, baseImage, nativeDependencies } = selectPinnedBaseImage(
      nextDeps,
      input.preferredFamily ?? current.baseImageFamily,
    );

    const nextPayload: DockerK8sExportPayload = {
      ...current,
      name: input.name?.trim() || current.name,
      imageRepository: input.imageRepository?.trim() || current.imageRepository,
      imageTag: input.imageTag?.trim() || current.imageTag,
      port: input.port ?? current.port,
      replicas: input.replicas ?? current.replicas,
      dependencies: nextDeps,
      nativeDependencies,
      baseImageFamily: family,
      baseImage,
      includeHelm: input.includeHelm ?? current.includeHelm,
      includeSbom: input.includeSbom ?? current.includeSbom,
      vendorPhoneHome: false,
    };

    try {
      const updated = this.stateRepo.updateWithOptimisticLock({
        tenantId,
        id,
        expectedVersion: input.expectedVersion,
        status: input.status ?? existing.status,
        payload: nextPayload,
        nowMs: startedAtMs,
      });
      if (!updated) {
        throw new DockerK8sExportServiceError(
          "NOT_FOUND",
          `Export ${id} not found for tenant ${tenantId}.`,
          404,
        );
      }
      this.circuitBreaker.recordSuccess(tenantId);
      this.recordUsage({
        tenantId,
        actorId,
        operation: "update_export",
        startedAtMs,
        statusCode: 200,
      });
      return toFeatureRecord<DockerK8sExportPayload>(updated);
    } catch (error) {
      if (error instanceof OptimisticLockError) {
        this.recordUsage({
          tenantId,
          actorId,
          operation: "update_export",
          startedAtMs,
          statusCode: 409,
        });
        throw error;
      }
      this.circuitBreaker.recordFailure(tenantId);
      this.recordUsage({
        tenantId,
        actorId,
        operation: "update_export",
        startedAtMs,
        statusCode: 500,
      });
      throw error;
    }
  }

  deleteExport(tenantId: string, actorId: string, id: string): boolean {
    const startedAtMs = this.nowMs();
    this.assertCircuitClosed(tenantId);
    const deleted = this.stateRepo.softDelete({
      tenantId,
      id,
      nowMs: startedAtMs,
    });
    this.circuitBreaker.recordSuccess(tenantId);
    this.recordUsage({
      tenantId,
      actorId,
      operation: "delete_export",
      startedAtMs,
      statusCode: deleted ? 200 : 404,
    });
    return deleted;
  }

  listBundles(
    tenantId: string,
    exportId: string,
    limit = 200,
  ): DockerK8sExportBundleRow[] {
    return this.bundleRepo.listByExport(tenantId, exportId, limit);
  }

  generateBundle(
    tenantId: string,
    actorId: string,
    exportId: string,
    input: GenerateBundleInput = {},
  ): GeneratedExportBundleResult {
    const startedAtMs = this.nowMs();
    this.assertCircuitClosed(tenantId);

    if (input.vendorPhoneHome === true) {
      this.circuitBreaker.recordFailure(tenantId);
      this.recordUsage({
        tenantId,
        actorId,
        operation: "generate_bundle",
        startedAtMs,
        statusCode: 400,
      });
      throw new DockerK8sExportServiceError(
        "VENDOR_PHONE_HOME_FORBIDDEN",
        "Self-hosted export bundles strictly forbid vendor phone-home.",
        400,
      );
    }

    const existing = this.stateRepo.findById(tenantId, exportId);
    if (!existing) {
      this.circuitBreaker.recordFailure(tenantId);
      this.recordUsage({
        tenantId,
        actorId,
        operation: "generate_bundle",
        startedAtMs,
        statusCode: 404,
      });
      throw new DockerK8sExportServiceError(
        "NOT_FOUND",
        `Export ${exportId} not found for tenant ${tenantId}.`,
        404,
      );
    }

    const record = toFeatureRecord<DockerK8sExportPayload>(existing);
    const payload = record.payload;

    const dependencies = input.dependenciesOverride
      ? normalizeDependencies(input.dependenciesOverride)
      : payload.dependencies;
    const { family, baseImage, nativeDependencies } = selectPinnedBaseImage(
      dependencies,
      input.preferredFamily ?? payload.baseImageFamily,
    );

    const helmIncluded = input.includeHelm ?? payload.includeHelm;
    const sbomIncluded = input.includeSbom ?? payload.includeSbom;
    const appVersion = input.appVersion?.trim() || payload.imageTag;
    const chartVersion = input.chartVersion?.trim() || "0.1.0";
    const generatedAtIso = new Date(startedAtMs).toISOString();

    const dockerfile = buildDockerfile({
      appName: payload.appName,
      port: payload.port,
      baseImage,
      family,
      nativeDependencies,
    });

    const helm = helmIncluded
      ? {
          chartYaml: buildHelmChartYaml({
            chartName: payload.appName,
            appVersion,
            chartVersion,
          }),
          valuesYaml: buildHelmValuesYaml({
            appName: payload.appName,
            imageRepository: payload.imageRepository,
            imageTag: appVersion,
            port: payload.port,
            replicas: payload.replicas,
          }),
        }
      : null;

    const sbom = sbomIncluded
      ? buildCycloneDxSbom({
          componentName: payload.appName,
          version: appVersion,
          dependencies,
          baseImage,
          generatedAtIso,
        })
      : null;

    const bundleSha256 = computeBundleSha256({
      exportId,
      baseImage,
      dockerfile,
      helm,
      sbom,
      vendorPhoneHome: false,
    });

    try {
      const bundleRow = this.bundleRepo.record({
        tenantId,
        exportId,
        baseImage,
        helmIncluded,
        sbomIncluded,
        vendorPhoneHome: false,
        bundleSha256,
        nowMs: startedAtMs,
      });

      this.stateRepo.updateWithOptimisticLock({
        tenantId,
        id: exportId,
        expectedVersion: existing.version,
        status: "exported",
        payload: {
          ...payload,
          dependencies,
          nativeDependencies,
          baseImageFamily: family,
          baseImage,
          includeHelm: helmIncluded,
          includeSbom: sbomIncluded,
          vendorPhoneHome: false,
          lastBundleSha256: bundleSha256,
          bundleCount: payload.bundleCount + 1,
        },
        nowMs: startedAtMs,
      });

      this.circuitBreaker.recordSuccess(tenantId);
      this.recordUsage({
        tenantId,
        actorId,
        operation: "generate_bundle",
        units: 1,
        startedAtMs,
        statusCode: 201,
      });

      return {
        exportId,
        bundleId: bundleRow.id,
        baseImageFamily: family,
        baseImage,
        nativeDependencies,
        dockerfile,
        helm,
        sbom,
        helmIncluded,
        sbomIncluded,
        vendorPhoneHome: false,
        bundleSha256,
        createdAt: bundleRow.createdAt,
      };
    } catch (error) {
      this.circuitBreaker.recordFailure(tenantId);
      this.recordUsage({
        tenantId,
        actorId,
        operation: "generate_bundle",
        startedAtMs,
        statusCode: 500,
      });
      throw error;
    }
  }
}
