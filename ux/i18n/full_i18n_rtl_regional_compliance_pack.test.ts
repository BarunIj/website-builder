import crypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildRegionalCompliancePolicy,
  detectTextDirection,
  extractIcuVariables,
  MAX_BUNDLE_GZIP_BYTES,
} from "./full_i18n_rtl_regional_compliance_pack_adapter";
import {
  F33_CLOUD_EVENT_TYPE,
  F33_CONTRACT,
  F33_FEATURE_ID,
} from "./full_i18n_rtl_regional_compliance_pack_schema";
import { FullI18nRtlRegionalCompliancePackService } from "./full_i18n_rtl_regional_compliance_pack_service";

describe("R36-F33 Full i18n, RTL & Regional Compliance Pack", () => {
  let db: ProdDb;
  let service: FullI18nRtlRegionalCompliancePackService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new FullI18nRtlRegionalCompliancePackService({ db });
  });

  it("supports full CRUD lifecycle and CloudEvent metadata", () => {
    const created = service.createBundle("tenant-a", "actor-1", "idem-1", {
      bundleName: "Storefront Core",
      defaultLocale: "en-US",
      supportedLocales: ["en-US", "ar-SA", "he-IL"],
      complianceRegion: "EU_GDPR",
    });

    expect(created.deduplicated).toBe(false);
    expect(created.row.status).toBe("active");
    expect(created.row.version).toBe(1);
    expect(created.event.type).toBe(F33_CLOUD_EVENT_TYPE);
    const payload = JSON.parse(created.row.payloadJson) as Record<
      string,
      unknown
    >;
    expect(payload.featureId).toBe(F33_FEATURE_ID);
    expect(payload.contract).toBe(F33_CONTRACT);

    const list = service.listBundles("tenant-a");
    expect(list).toHaveLength(1);
    expect(service.getBundle("tenant-a", created.row.id)?.id).toBe(
      created.row.id,
    );

    const updated = service.updateBundle(
      "tenant-a",
      "actor-1",
      created.row.id,
      {
        expectedVersion: 1,
        status: "paused",
        supportedLocales: ["en-US", "ar-SA", "he-IL", "fa-IR"],
      },
    );
    expect(updated.row.status).toBe("paused");
    expect(updated.row.version).toBe(2);

    const deleted = service.softDeleteBundle(
      "tenant-a",
      "actor-1",
      created.row.id,
    );
    expect(deleted.deleted).toBe(true);
    expect(service.getBundle("tenant-a", created.row.id)).toBeNull();
    expect(service.listBundles("tenant-a")).toHaveLength(0);
  });

  it("deduplicates createBundle requests by tenantId and idempotencyKey", () => {
    const first = service.createBundle("tenant-a", "actor-1", "idem-dup", {
      bundleName: "Checkout Pack",
      defaultLocale: "en-US",
      supportedLocales: ["en-US"],
      complianceRegion: "US_CCPA",
    });
    const second = service.createBundle("tenant-a", "actor-2", "idem-dup", {
      bundleName: "Checkout Pack",
      defaultLocale: "en-US",
      supportedLocales: ["en-US"],
      complianceRegion: "US_CCPA",
    });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.row.id).toBe(first.row.id);
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const created = service.createBundle("tenant-a", "actor-1", "idem-lock", {
      bundleName: "Lock Bundle",
      defaultLocale: "en-US",
      supportedLocales: ["en-US"],
      complianceRegion: "GLOBAL",
    });

    service.updateBundle("tenant-a", "actor-1", created.row.id, {
      expectedVersion: 1,
      status: "paused",
    });

    expect(() =>
      service.updateBundle("tenant-a", "actor-1", created.row.id, {
        expectedVersion: 1,
        status: "archived",
      }),
    ).toThrow(OptimisticLockError);
  });

  it("auto-detects RTL for ar-SA, he-IL, fa-IR, ur-PK and LTR for en-US/fr-FR", () => {
    expect(detectTextDirection("ar-SA")).toBe("rtl");
    expect(detectTextDirection("he-IL")).toBe("rtl");
    expect(detectTextDirection("fa-IR")).toBe("rtl");
    expect(detectTextDirection("ur-PK")).toBe("rtl");
    expect(detectTextDirection("AR_EG")).toBe("rtl");
    expect(detectTextDirection("en-US")).toBe("ltr");
    expect(detectTextDirection("fr-FR")).toBe("ltr");

    const bundle = service.createBundle("tenant-rtl", "actor-1", "idem-rtl", {
      bundleName: "MENA Bundle",
      defaultLocale: "ar-SA",
      supportedLocales: ["ar-SA", "he-IL", "en-US"],
      complianceRegion: "ME_RTL",
    });

    const arEntry = service.upsertEntry("tenant-rtl", "actor-1", {
      bundleId: bundle.row.id,
      locale: "ar-SA",
      messageKey: "hero.greeting",
      messageValue: "مرحبا {userName}، لديك {count} إشعارات",
      complianceTag: "rtl-ui",
    });
    expect(arEntry.direction).toBe("rtl");
    expect(arEntry.entry.direction).toBe("rtl");
    expect(arEntry.icuVariables).toEqual(["count", "userName"]);

    const heEntry = service.upsertEntry("tenant-rtl", "actor-1", {
      bundleId: bundle.row.id,
      locale: "he-IL",
      messageKey: "hero.title",
      messageValue: "שלום {name}",
      complianceTag: null,
    });
    expect(heEntry.direction).toBe("rtl");
  });

  it("extracts sorted unique ICU variables including plural/select syntax", () => {
    const vars = extractIcuVariables(
      "Hello {userName}, you have {count, plural, one {# item} other {# items}} from {storeName} and {userName}.",
    );
    expect(vars).toEqual(["count", "storeName", "userName"]);
  });

  it("compiles locale bundle with real gzip SLA (< 15360 bytes) and deterministic SHA-256", () => {
    const bundle = service.createBundle("tenant-sla", "actor-1", "idem-sla", {
      bundleName: "India DPDP Pack",
      defaultLocale: "en-IN",
      supportedLocales: ["en-IN", "hi-IN"],
      complianceRegion: "IN_DPDP",
    });

    service.upsertEntry("tenant-sla", "actor-1", {
      bundleId: bundle.row.id,
      locale: "en-IN",
      messageKey: "consent.banner",
      messageValue: "Hi {userName}, we process {dataCount} fields under DPDP.",
      complianceTag: "DPDP_NOTICE",
    });
    service.upsertEntry("tenant-sla", "actor-1", {
      bundleId: bundle.row.id,
      locale: "en-IN",
      messageKey: "auth.welcome",
      messageValue: "Welcome back, {userName}!",
      complianceTag: null,
    });

    const compiled1 = service.compileBundle(
      "tenant-sla",
      bundle.row.id,
      "en-IN",
    );
    const compiled2 = service.compileBundle(
      "tenant-sla",
      bundle.row.id,
      "en-IN",
    );

    expect(compiled1.direction).toBe("ltr");
    expect(compiled1.entryCount).toBe(2);
    expect(compiled1.gzipBytes).toBeGreaterThan(0);
    expect(compiled1.gzipBytes).toBeLessThan(MAX_BUNDLE_GZIP_BYTES);
    expect(compiled1.withinSla).toBe(true);
    expect(compiled1.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(compiled1.sha256).toBe(compiled2.sha256);
    expect(compiled1.icuVariables).toEqual(["dataCount", "userName"]);
    expect(compiled1.compliancePolicy.frameworks).toContain("DPDP");
    expect(compiled1.compliancePolicy.headers["X-Compliance-Framework"]).toBe(
      "DPDP",
    );
  });

  it("flags oversized incompressible bundles as violating the 15KB gzip SLA", () => {
    const bundle = service.createBundle("tenant-big", "actor-1", "idem-big", {
      bundleName: "Oversized Pack",
      defaultLocale: "en-US",
      supportedLocales: ["en-US"],
      complianceRegion: "GLOBAL",
    });

    // Two random base64 blobs exceed 15 KB even after gzip compression.
    service.upsertEntry("tenant-big", "actor-1", {
      bundleId: bundle.row.id,
      locale: "en-US",
      messageKey: "blob.1",
      messageValue: crypto.randomBytes(10_000).toString("base64"),
      complianceTag: null,
    });
    service.upsertEntry("tenant-big", "actor-1", {
      bundleId: bundle.row.id,
      locale: "en-US",
      messageKey: "blob.2",
      messageValue: crypto.randomBytes(10_000).toString("base64"),
      complianceTag: null,
    });

    const compiled = service.compileBundle(
      "tenant-big",
      bundle.row.id,
      "en-US",
    );
    expect(compiled.gzipBytes).toBeGreaterThanOrEqual(MAX_BUNDLE_GZIP_BYTES);
    expect(compiled.withinSla).toBe(false);
  });

  it("generates accurate regional compliance headers for GDPR, DPDP, CCPA, and RTL", () => {
    const gdpr = buildRegionalCompliancePolicy("EU_GDPR", "de-DE");
    expect(gdpr.frameworks).toContain("GDPR");
    expect(gdpr.headers["X-Consent-Required"]).toBe("explicit-opt-in");

    const dpdp = buildRegionalCompliancePolicy("IN_DPDP", "en-IN");
    expect(dpdp.frameworks).toContain("DPDP");
    expect(dpdp.headers["X-Data-Residency"]).toBe("in-south");

    const ccpa = buildRegionalCompliancePolicy("US_CCPA", "en-US");
    expect(ccpa.frameworks).toContain("CCPA");
    expect(ccpa.headers["X-GPC-Honored"]).toBe("true");

    const rtl = buildRegionalCompliancePolicy("ME_RTL", "ar-AE");
    expect(rtl.frameworks).toContain("RTL");
    expect(rtl.direction).toBe("rtl");
    expect(rtl.rtlMirroringRequired).toBe(true);
    expect(rtl.headers["X-RTL-Mirroring"]).toBe("enabled");
  });

  it("enforces strict cross-tenant isolation", () => {
    const created = service.createBundle("tenant-a", "actor-a", "idem-iso", {
      bundleName: "Secret Bundle",
      defaultLocale: "en-US",
      supportedLocales: ["en-US"],
      complianceRegion: "EU_GDPR",
    });

    service.upsertEntry("tenant-a", "actor-a", {
      bundleId: created.row.id,
      locale: "en-US",
      messageKey: "secret.key",
      messageValue: "Tenant A only",
      complianceTag: null,
    });

    expect(service.getBundle("tenant-b", created.row.id)).toBeNull();
    expect(service.listBundles("tenant-b")).toHaveLength(0);
    expect(
      service.softDeleteBundle("tenant-b", "actor-b", created.row.id).deleted,
    ).toBe(false);
    expect(() =>
      service.updateBundle("tenant-b", "actor-b", created.row.id, {
        expectedVersion: 1,
        status: "archived",
      }),
    ).toThrow(/not found/);
    expect(() =>
      service.upsertEntry("tenant-b", "actor-b", {
        bundleId: created.row.id,
        locale: "en-US",
        messageKey: "evil.key",
        messageValue: "injected",
        complianceTag: null,
      }),
    ).toThrow(/not found/);
    expect(() =>
      service.compileBundle("tenant-b", created.row.id, "en-US"),
    ).toThrow(/not found/);
  });
});
