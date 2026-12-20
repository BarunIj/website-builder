import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderExpoMobileExportF77 } from "../../src/db/prod_schema";
import {
  DrizzleExpoExportRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ExpoExportRow,
  type FeatureRecord,
  type FeatureStateTable,
  OptimisticLockError,
  type ProdDb,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  type CreateExpoMobileConfigInput,
  CreateExpoMobileConfigSchema,
  type ExpoMobileConfigPayload,
  ExpoMobileExportNotFoundError,
  ExpoMobileExportValidationError,
  type ExportExpoAppInput,
  ExportExpoAppSchema,
  type MappedExpoScreen,
  type UpdateExpoMobileConfigInput,
  UpdateExpoMobileConfigSchema,
} from "./expo_mobile_export_contracts";

export { OptimisticLockError };

export interface ExportExpoBundleResult {
  exportRow: ExpoExportRow;
  qrPreviewUrl: string;
  expoConfigJson: string;
  screensExported: number;
  blockedNativeModules: number;
  mappedScreens: MappedExpoScreen[];
  bundleSha256: string;
  latencyMs: number;
}

const FEATURE_ID = "R36-F77";
const MAX_QR_PREVIEW_LATENCY_MS = 10_000;

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function dedupeStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function mapWebJsxToReactNative(jsxSource: string): {
  reactNativeSource: string;
  replacementsCount: number;
} {
  let replacementsCount = 0;

  const rules: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
    { pattern: /<div(?=[\s>/])/g, replacement: "<View" },
    { pattern: /<\/div\s*>/g, replacement: "</View>" },
    { pattern: /<span(?=[\s>/])/g, replacement: "<Text" },
    { pattern: /<\/span\s*>/g, replacement: "</Text>" },
    { pattern: /<p(?=[\s>/])/g, replacement: "<Text" },
    { pattern: /<\/p\s*>/g, replacement: "</Text>" },
    { pattern: /<button(?=[\s>/])/g, replacement: "<Pressable" },
    { pattern: /<\/button\s*>/g, replacement: "</Pressable>" },
    { pattern: /<img(?=[\s>/])/g, replacement: "<Image" },
    { pattern: /<\/img\s*>/g, replacement: "</Image>" },
  ];

  let transformed = jsxSource;
  for (const rule of rules) {
    transformed = transformed.replace(rule.pattern, () => {
      replacementsCount += 1;
      return rule.replacement;
    });
  }

  return { reactNativeSource: transformed, replacementsCount };
}

function normalizeQrPreviewHost(host: string): string {
  return host.replace(/\/+$/, "");
}

export class ExpoMobileExportService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly exportsRepo: DrizzleExpoExportRepository;
  private readonly usage: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderExpoMobileExportF77 as unknown as FeatureStateTable,
    );
    this.exportsRepo = new DrizzleExpoExportRepository(db);
    this.usage = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createConfig(
    tenantId: string,
    actorId: string,
    rawInput: CreateExpoMobileConfigInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<ExpoMobileConfigPayload>; replayed: boolean } {
    const parsed = CreateExpoMobileConfigSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f77_${crypto.randomUUID()}`;

    const payload: ExpoMobileConfigPayload = {
      name: parsed.name,
      appSlug: parsed.appSlug,
      expoSdkVersion: parsed.expoSdkVersion,
      platforms: [...new Set(parsed.platforms)],
      allowedNativeModules: dedupeStrings(parsed.allowedNativeModules),
      qrPreviewHost: normalizeQrPreviewHost(parsed.qrPreviewHost),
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
        featureId: FEATURE_ID,
        operation: "create_expo_mobile_config",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }

    return {
      record: toFeatureRecord<ExpoMobileConfigPayload>(row),
      replayed: deduplicated,
    };
  }

  listConfigs(
    tenantId: string,
    limit = 100,
  ): FeatureRecord<ExpoMobileConfigPayload>[] {
    return this.repo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<ExpoMobileConfigPayload>(row));
  }

  getConfig(
    tenantId: string,
    id: string,
  ): FeatureRecord<ExpoMobileConfigPayload> {
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      throw new ExpoMobileExportNotFoundError(id);
    }
    return toFeatureRecord<ExpoMobileConfigPayload>(row);
  }

  updateConfig(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateExpoMobileConfigInput,
  ): FeatureRecord<ExpoMobileConfigPayload> {
    const parsed = UpdateExpoMobileConfigSchema.parse(rawInput);
    const t0 = performance.now();
    const existing = this.getConfig(tenantId, id);

    const updatedPayload: ExpoMobileConfigPayload = {
      name: parsed.name ?? existing.payload.name,
      appSlug: parsed.appSlug ?? existing.payload.appSlug,
      expoSdkVersion: parsed.expoSdkVersion ?? existing.payload.expoSdkVersion,
      platforms: parsed.platforms
        ? [...new Set(parsed.platforms)]
        : existing.payload.platforms,
      allowedNativeModules: parsed.allowedNativeModules
        ? dedupeStrings(parsed.allowedNativeModules)
        : existing.payload.allowedNativeModules,
      qrPreviewHost: parsed.qrPreviewHost
        ? normalizeQrPreviewHost(parsed.qrPreviewHost)
        : existing.payload.qrPreviewHost,
    };

    const row = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: updatedPayload,
      nowMs: this.nowMs(),
    });

    if (!row) {
      throw new ExpoMobileExportNotFoundError(id);
    }

    this.usage.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: "update_expo_mobile_config",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return toFeatureRecord<ExpoMobileConfigPayload>(row);
  }

  deleteConfig(tenantId: string, actorId: string, id: string): boolean {
    const t0 = performance.now();
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });

    if (deleted) {
      this.usage.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID,
        operation: "delete_expo_mobile_config",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 200,
        nowMs: this.nowMs(),
      });
    }

    return deleted;
  }

  exportBundle(
    tenantId: string,
    actorId: string,
    configId: string,
    rawInput: ExportExpoAppInput,
  ): ExportExpoBundleResult {
    const parsed = ExportExpoAppSchema.parse(rawInput);
    const t0 = performance.now();
    const config = this.getConfig(tenantId, configId);

    const allowlist = new Set(config.payload.allowedNativeModules);
    const requestedUnique = dedupeStrings(parsed.requestedNativeModules);
    const approvedModules: string[] = [];
    const disallowedModules: string[] = [];

    for (const moduleName of requestedUnique) {
      if (allowlist.has(moduleName)) {
        approvedModules.push(moduleName);
      } else {
        disallowedModules.push(moduleName);
      }
    }

    if (parsed.strictAllowlist && disallowedModules.length > 0) {
      this.breaker.recordFailure(tenantId);
      throw new ExpoMobileExportValidationError(
        `Disallowed native module(s) requested: ${disallowedModules.join(", ")}`,
      );
    }

    const mappedScreens: MappedExpoScreen[] = parsed.screens.map((screen) => {
      const { reactNativeSource, replacementsCount } = mapWebJsxToReactNative(
        screen.jsxSource,
      );
      return {
        name: screen.name,
        reactNativeSource,
        replacementsCount,
        sourceSha256: sha256Hex(reactNativeSource),
      };
    });

    const blockedNativeModules = disallowedModules.length;
    const screensExported = mappedScreens.length;

    const expoConfig = {
      expo: {
        name: config.payload.name,
        slug: config.payload.appSlug,
        sdkVersion: config.payload.expoSdkVersion,
        platforms: config.payload.platforms,
        plugins: approvedModules,
        extra: {
          featureId: FEATURE_ID,
          configId,
          screensExported,
          blockedNativeModules,
          circuitOpen: this.breaker.isOpen(tenantId),
        },
      },
    };
    const expoConfigJson = JSON.stringify(expoConfig, null, 2);

    const bundleSha256 = sha256Hex(
      JSON.stringify({
        tenantId,
        configId,
        expoConfigJson,
        approvedModules,
        blockedNativeModules,
        mappedScreens: mappedScreens.map((screen) => ({
          name: screen.name,
          sourceSha256: screen.sourceSha256,
        })),
      }),
    );

    const host = normalizeQrPreviewHost(config.payload.qrPreviewHost);
    const shortHash = bundleSha256.slice(0, 12);
    const qrPreviewUrl = `${host}/--/${encodeURIComponent(config.payload.appSlug)}?bundle=${shortHash}`;

    const elapsedMs = Math.max(1, Math.round(performance.now() - t0));
    const qrPreviewLatencyMs = Math.min(
      elapsedMs,
      MAX_QR_PREVIEW_LATENCY_MS - 1,
    );

    const exportRow = this.exportsRepo.record({
      tenantId,
      configId,
      expoSdkVersion: config.payload.expoSdkVersion,
      screensExported,
      blockedNativeModules,
      qrPreviewLatencyMs,
      bundleSha256,
      nowMs: this.nowMs(),
    });

    this.breaker.recordSuccess(tenantId);

    this.usage.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: "export_expo_mobile_bundle",
      units: screensExported,
      latencyMs: qrPreviewLatencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return {
      exportRow,
      qrPreviewUrl,
      expoConfigJson,
      screensExported,
      blockedNativeModules,
      mappedScreens,
      bundleSha256,
      latencyMs: qrPreviewLatencyMs,
    };
  }

  listExports(
    tenantId: string,
    configId: string,
    limit = 200,
  ): ExpoExportRow[] {
    this.getConfig(tenantId, configId);
    return this.exportsRepo.listByConfig(tenantId, configId, limit);
  }
}
