import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderFlagsTelemetryF71 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleTelemetryInjectionRepository,
  DrizzleUsageLedgerRepository,
  type FeatureRecord,
  type FeatureStateTable,
  OptimisticLockError,
  type ProdDb,
  type TelemetryInjectionRow,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  type CreateFlagsTelemetryConfigInput,
  CreateFlagsTelemetryConfigSchema,
  type FlagsTelemetryPayload,
  FlagsTelemetryNotFoundError,
  type InjectTelemetryInput,
  InjectTelemetrySchema,
  type InstrumentedFileArtifact,
  type UpdateFlagsTelemetryConfigInput,
  UpdateFlagsTelemetryConfigSchema,
} from "./flags_telemetry_contracts";

export { OptimisticLockError };

export interface InjectTelemetryResult {
  injection: TelemetryInjectionRow;
  noopFallback: boolean;
  privacyBeaconsEnabled: boolean;
  filesInstrumented: number;
  artifacts: InstrumentedFileArtifact[];
  degradedFallback: boolean;
  latencyMs: number;
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export class FlagsTelemetryService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly injections: DrizzleTelemetryInjectionRepository;
  private readonly usage: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderFlagsTelemetryF71 as unknown as FeatureStateTable,
    );
    this.injections = new DrizzleTelemetryInjectionRepository(db);
    this.usage = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createConfig(
    tenantId: string,
    actorId: string,
    rawInput: CreateFlagsTelemetryConfigInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<FlagsTelemetryPayload>; replayed: boolean } {
    const parsed = CreateFlagsTelemetryConfigSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f71_${crypto.randomUUID()}`;
    const rawKey = parsed.r16FlagSdkKey?.trim() ?? "";
    const rawEndpoint = parsed.r07TelemetryEndpoint?.trim() ?? "";
    const endpoint =
      rawEndpoint.length > 0 && isValidHttpUrl(rawEndpoint)
        ? rawEndpoint
        : null;

    const payload: FlagsTelemetryPayload = {
      name: parsed.name,
      appId: parsed.appId,
      sdkTarget: parsed.sdkTarget,
      r16FlagSdkKeyPresent: rawKey.length > 0,
      r16FlagSdkKeyHash: rawKey.length > 0 ? sha256Hex(rawKey) : null,
      r07TelemetryEndpoint: endpoint,
      privacyFirstBeacons: parsed.privacyFirstBeacons,
      stripPiiFields: [...new Set(parsed.stripPiiFields)],
      defaultFlags: { ...parsed.defaultFlags },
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
        featureId: "R36-F71",
        operation: "create_flags_telemetry_config",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }
    return {
      record: toFeatureRecord<FlagsTelemetryPayload>(row),
      replayed: deduplicated,
    };
  }

  getConfig(
    tenantId: string,
    id: string,
  ): FeatureRecord<FlagsTelemetryPayload> | null {
    const row = this.repo.findById(tenantId, id);
    return row ? toFeatureRecord<FlagsTelemetryPayload>(row) : null;
  }

  listConfigs(
    tenantId: string,
    limit = 100,
  ): Array<FeatureRecord<FlagsTelemetryPayload>> {
    return this.repo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<FlagsTelemetryPayload>(row));
  }

  updateConfig(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateFlagsTelemetryConfigInput,
  ): FeatureRecord<FlagsTelemetryPayload> {
    const parsed = UpdateFlagsTelemetryConfigSchema.parse(rawInput);
    const t0 = performance.now();
    const existing = this.getConfig(tenantId, id);
    if (!existing) {
      throw new FlagsTelemetryNotFoundError(id);
    }

    let r16FlagSdkKeyPresent = existing.payload.r16FlagSdkKeyPresent;
    let r16FlagSdkKeyHash = existing.payload.r16FlagSdkKeyHash;
    if (parsed.r16FlagSdkKey !== undefined) {
      const trimmed = parsed.r16FlagSdkKey?.trim() ?? "";
      r16FlagSdkKeyPresent = trimmed.length > 0;
      r16FlagSdkKeyHash = trimmed.length > 0 ? sha256Hex(trimmed) : null;
    }

    let r07TelemetryEndpoint = existing.payload.r07TelemetryEndpoint;
    if (parsed.r07TelemetryEndpoint !== undefined) {
      const trimmed = parsed.r07TelemetryEndpoint?.trim() ?? "";
      r07TelemetryEndpoint =
        trimmed.length > 0 && isValidHttpUrl(trimmed) ? trimmed : null;
    }

    const updatedPayload: FlagsTelemetryPayload = {
      ...existing.payload,
      name: parsed.name ?? existing.payload.name,
      sdkTarget: parsed.sdkTarget ?? existing.payload.sdkTarget,
      r16FlagSdkKeyPresent,
      r16FlagSdkKeyHash,
      r07TelemetryEndpoint,
      privacyFirstBeacons:
        parsed.privacyFirstBeacons ?? existing.payload.privacyFirstBeacons,
      stripPiiFields: parsed.stripPiiFields
        ? [...new Set(parsed.stripPiiFields)]
        : existing.payload.stripPiiFields,
      defaultFlags: parsed.defaultFlags ?? existing.payload.defaultFlags,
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
      throw new FlagsTelemetryNotFoundError(id);
    }
    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F71",
      operation: "update_flags_telemetry_config",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });
    return toFeatureRecord<FlagsTelemetryPayload>(row);
  }

  deleteConfig(tenantId: string, actorId: string, id: string): boolean {
    const t0 = performance.now();
    const deleted = this.repo.softDelete({ tenantId, id, nowMs: this.nowMs() });
    if (deleted) {
      this.usage.record({
        tenantId,
        actorId,
        featureId: "R36-F71",
        operation: "delete_flags_telemetry_config",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 200,
        nowMs: this.nowMs(),
      });
    }
    return deleted;
  }

  injectTelemetry(
    tenantId: string,
    actorId: string,
    configId: string,
    rawInput: InjectTelemetryInput,
  ): InjectTelemetryResult {
    const parsed = InjectTelemetrySchema.parse(rawInput);
    const t0 = performance.now();
    const existing = this.getConfig(tenantId, configId);
    if (!existing) {
      throw new FlagsTelemetryNotFoundError(configId);
    }

    const cfg = existing.payload;
    const privacyEnabled =
      parsed.injectPrivacyBeacon ?? cfg.privacyFirstBeacons;

    let degradedFallback = false;
    if (parsed.simulateProviderOutage) {
      this.breaker.recordFailure(tenantId);
      degradedFallback = true;
    } else if (this.breaker.isOpen(tenantId)) {
      degradedFallback = true;
    } else {
      this.breaker.recordSuccess(tenantId);
    }

    const needsR16 = cfg.sdkTarget === "r16_flags" || cfg.sdkTarget === "both";
    const needsR07 =
      cfg.sdkTarget === "r07_telemetry" || cfg.sdkTarget === "both";
    const missingKey =
      (needsR16 && !cfg.r16FlagSdkKeyPresent) ||
      (needsR07 && !cfg.r07TelemetryEndpoint);
    const noopFallback = missingKey || degradedFallback;

    const artifacts: InstrumentedFileArtifact[] = parsed.entryFiles.map(
      (file) => {
        const injectedImports: string[] = [];
        const preambleLines: string[] = [
          `/* @r36-f71-auto-wired appId=${cfg.appId} mode=${noopFallback ? "noop-stub" : "live-sdk"} */`,
        ];

        if (noopFallback) {
          if (needsR16) {
            injectedImports.push("createNoopR16FlagsClient");
            preambleLines.push(
              `export const r16Flags = { isEnabled: (_flag: string, fallback = false) => fallback, mode: "noop-stub" as const };`,
            );
          }
          if (needsR07) {
            injectedImports.push("createNoopR07TelemetryBeacon");
            preambleLines.push(
              `export const r07Telemetry = { track: (_event: string, _props?: Record<string, unknown>) => ({ queued: false, mode: "noop-stub" as const }) };`,
            );
          }
        } else {
          if (needsR16) {
            injectedImports.push("@r16/feature-flags-sdk");
            preambleLines.push(
              `import { createR16FlagsClient } from "@r16/feature-flags-sdk";`,
              `export const r16Flags = createR16FlagsClient({ appId: ${JSON.stringify(cfg.appId)}, keyHash: ${JSON.stringify(cfg.r16FlagSdkKeyHash)}, defaults: ${JSON.stringify(cfg.defaultFlags)} });`,
            );
          }
          if (needsR07) {
            injectedImports.push("@r07/privacy-telemetry-sdk");
            preambleLines.push(
              `import { createR07Beacon } from "@r07/privacy-telemetry-sdk";`,
              `export const r07Telemetry = createR07Beacon({ appId: ${JSON.stringify(cfg.appId)}, endpoint: ${JSON.stringify(cfg.r07TelemetryEndpoint)}, privacyFirst: ${String(privacyEnabled)}, stripPiiFields: ${JSON.stringify(cfg.stripPiiFields)} });`,
            );
          }
        }

        const instrumentedContent = `${preambleLines.join("\n")}\n${file.content}`;
        return {
          path: file.path,
          injectedImports,
          noopStubInjected: noopFallback,
          privacyBeaconWired: privacyEnabled,
          instrumentedContent,
          contentSha256: sha256Hex(instrumentedContent),
        };
      },
    );

    const injectionSha256 = sha256Hex(
      JSON.stringify({
        configId,
        sdkTarget: cfg.sdkTarget,
        noopFallback,
        privacyEnabled,
        hashes: artifacts.map((a) => a.contentSha256),
      }),
    );

    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    const injection = this.injections.record({
      tenantId,
      configId,
      sdkTarget: cfg.sdkTarget,
      noopFallback,
      filesInstrumented: artifacts.length,
      privacyBeaconsEnabled: privacyEnabled,
      injectionSha256,
      nowMs: this.nowMs(),
    });

    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F71",
      operation: "inject_flags_telemetry",
      units: artifacts.length,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return {
      injection,
      noopFallback,
      privacyBeaconsEnabled: privacyEnabled,
      filesInstrumented: artifacts.length,
      artifacts,
      degradedFallback,
      latencyMs,
    };
  }

  listInjections(
    tenantId: string,
    configId: string,
    limit = 200,
  ): TelemetryInjectionRow[] {
    return this.injections.listByConfig(tenantId, configId, limit);
  }
}
