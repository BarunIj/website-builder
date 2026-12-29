import * as schema from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleLocaleEntryRepository,
  OptimisticLockError,
  type FeatureStateRow,
  type FeatureStateTable,
  type LocaleEntryRow,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  sha256Checksum,
  TenantCircuitBreaker,
  type CloudEventEnvelope,
} from "../../src/server/prod/runtime_primitives";
import {
  compileLocaleMessages,
  detectTextDirection,
  extractIcuVariables,
  type CompiledLocaleArtifact,
  type TextDirection,
} from "./full_i18n_rtl_regional_compliance_pack_adapter";
import {
  CompileLocaleBundleSchema,
  F33_CLOUD_EVENT_TYPE,
  F33_CONTRACT,
  F33_FEATURE_ID,
  I18nBundleCreateSchema,
  I18nBundlePatchSchema,
  UpsertLocaleEntrySchema,
  type ComplianceRegion,
} from "./full_i18n_rtl_regional_compliance_pack_schema";

interface StoredBundlePayload {
  featureId: string;
  contract: string;
  actorId: string;
  bundleName: string;
  defaultLocale: string;
  supportedLocales: string[];
  complianceRegion: ComplianceRegion;
  checksum?: string;
}

export class FullI18nRtlRegionalCompliancePackService {
  private readonly bundleRepo: DrizzleFeatureStateRepository;
  private readonly entryRepo: DrizzleLocaleEntryRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;

  constructor(params: { db: ProdDb; circuitBreaker?: TenantCircuitBreaker }) {
    this.bundleRepo = new DrizzleFeatureStateRepository(
      params.db,
      schema.websiteBuilderI18nOverrideBundlesF33 as unknown as FeatureStateTable,
    );
    this.entryRepo = new DrizzleLocaleEntryRepository(params.db);
    this.circuitBreaker = params.circuitBreaker ?? new TenantCircuitBreaker();
  }

  createBundle(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: unknown,
  ): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
  } {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error("CIRCUIT_BREAKER_OPEN");
    }
    const parsed = I18nBundleCreateSchema.parse(rawInput);
    const payload: StoredBundlePayload = {
      featureId: F33_FEATURE_ID,
      contract: F33_CONTRACT,
      actorId,
      bundleName: parsed.bundleName,
      defaultLocale: parsed.defaultLocale,
      supportedLocales: parsed.supportedLocales,
      complianceRegion: parsed.complianceRegion,
      checksum: sha256Checksum(parsed),
    };

    const { row, deduplicated } = this.bundleRepo.create({
      tenantId,
      idempotencyKey,
      status: "active",
      payload,
    });
    this.circuitBreaker.recordSuccess(tenantId);

    const event = buildCloudEvent({
      type: F33_CLOUD_EVENT_TYPE,
      source: `/tenants/${tenantId}/ux/i18n`,
      subject: row.id,
      data: {
        action: "i18n_bundle.created",
        bundleId: row.id,
        bundleName: parsed.bundleName,
        defaultLocale: parsed.defaultLocale,
        complianceRegion: parsed.complianceRegion,
        deduplicated,
      },
    });

    return { row, deduplicated, event };
  }

  listBundles(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.bundleRepo.listByTenant(tenantId, limit);
  }

  getBundle(tenantId: string, id: string): FeatureStateRow | null {
    return this.bundleRepo.findById(tenantId, id);
  }

  updateBundle(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): { row: FeatureStateRow; event: CloudEventEnvelope } {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error("CIRCUIT_BREAKER_OPEN");
    }
    const parsed = I18nBundlePatchSchema.parse(rawInput);
    const existing = this.bundleRepo.findById(tenantId, id);
    if (!existing) {
      throw new Error(`i18n bundle not found: ${id}`);
    }
    const current = JSON.parse(existing.payloadJson) as StoredBundlePayload;
    const nextPayload: StoredBundlePayload = {
      ...current,
      actorId,
      supportedLocales: parsed.supportedLocales ?? current.supportedLocales,
      checksum: sha256Checksum({
        bundleName: current.bundleName,
        defaultLocale: current.defaultLocale,
        supportedLocales: parsed.supportedLocales ?? current.supportedLocales,
        complianceRegion: current.complianceRegion,
        status: parsed.status ?? existing.status,
      }),
    };

    const updated = this.bundleRepo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: nextPayload,
    });
    if (!updated) {
      throw new OptimisticLockError(parsed.expectedVersion, existing.version);
    }
    this.circuitBreaker.recordSuccess(tenantId);

    const event = buildCloudEvent({
      type: F33_CLOUD_EVENT_TYPE,
      source: `/tenants/${tenantId}/ux/i18n`,
      subject: updated.id,
      data: {
        action: "i18n_bundle.updated",
        bundleId: updated.id,
        status: updated.status,
        version: updated.version,
      },
    });

    return { row: updated, event };
  }

  softDeleteBundle(
    tenantId: string,
    actorId: string,
    id: string,
  ): { deleted: boolean; event: CloudEventEnvelope } {
    const deleted = this.bundleRepo.softDelete({ tenantId, id });
    const event = buildCloudEvent({
      type: F33_CLOUD_EVENT_TYPE,
      source: `/tenants/${tenantId}/ux/i18n`,
      subject: id,
      data: {
        action: "i18n_bundle.deleted",
        bundleId: id,
        actorId,
        deleted,
      },
    });
    return { deleted, event };
  }

  upsertEntry(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
  ): {
    entry: LocaleEntryRow;
    direction: TextDirection;
    icuVariables: string[];
    event: CloudEventEnvelope;
  } {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error("CIRCUIT_BREAKER_OPEN");
    }
    const parsed = UpsertLocaleEntrySchema.parse(rawInput);
    const bundle = this.bundleRepo.findById(tenantId, parsed.bundleId);
    if (!bundle) {
      throw new Error(`i18n bundle not found: ${parsed.bundleId}`);
    }

    const direction = detectTextDirection(parsed.locale);
    const entry = this.entryRepo.upsert({
      tenantId,
      bundleId: parsed.bundleId,
      locale: parsed.locale,
      messageKey: parsed.messageKey,
      messageValue: parsed.messageValue,
      direction,
      complianceTag: parsed.complianceTag ?? null,
    });
    const icuVariables = extractIcuVariables(parsed.messageValue);
    this.circuitBreaker.recordSuccess(tenantId);

    const event = buildCloudEvent({
      type: F33_CLOUD_EVENT_TYPE,
      source: `/tenants/${tenantId}/ux/i18n/entries`,
      subject: entry.id,
      data: {
        action: "i18n_entry.upserted",
        bundleId: parsed.bundleId,
        locale: parsed.locale,
        messageKey: parsed.messageKey,
        direction,
        actorId,
        complianceTag: parsed.complianceTag ?? null,
      },
    });

    return { entry, direction, icuVariables, event };
  }

  compileBundle(
    tenantId: string,
    bundleId: string,
    locale: string,
  ): CompiledLocaleArtifact {
    const parsed = CompileLocaleBundleSchema.parse({ bundleId, locale });
    const bundle = this.bundleRepo.findById(tenantId, parsed.bundleId);
    if (!bundle) {
      throw new Error(`i18n bundle not found: ${parsed.bundleId}`);
    }
    const payload = JSON.parse(bundle.payloadJson) as StoredBundlePayload;
    const rows = this.entryRepo.listByBundleLocale(
      tenantId,
      parsed.bundleId,
      parsed.locale,
    );
    const entries: Record<string, string> = {};
    for (const row of rows) {
      entries[row.messageKey] = row.messageValue;
    }

    return compileLocaleMessages({
      locale: parsed.locale,
      complianceRegion: payload.complianceRegion,
      entries,
    });
  }
}
