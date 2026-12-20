import crypto from "node:crypto";
import zlib from "node:zlib";
import type { ComplianceRegion } from "./full_i18n_rtl_regional_compliance_pack_schema";

export const MAX_BUNDLE_GZIP_BYTES = 15 * 1024; // 15 KB (15360 bytes) SLA

export const RTL_LOCALE_PREFIXES = ["ar", "he", "fa", "ur"] as const;

export type TextDirection = "ltr" | "rtl";

export interface RegionalCompliancePolicy {
  region: ComplianceRegion;
  frameworks: string[];
  direction: TextDirection;
  headers: Record<string, string>;
  requiresConsentBanner: boolean;
  dataResidencyNote: string;
  rtlMirroringRequired: boolean;
}

/**
 * Detects text direction from a BCP-47 locale tag using RTL language prefixes
 * for Arabic (ar), Hebrew (he), Persian/Farsi (fa), and Urdu (ur).
 */
export function detectTextDirection(locale: string): TextDirection {
  const normalized = locale.trim().toLowerCase();
  const baseLang = normalized.split(/[-_]/)[0] ?? normalized;
  return (RTL_LOCALE_PREFIXES as readonly string[]).includes(baseLang)
    ? "rtl"
    : "ltr";
}

/**
 * Extracts unique, sorted ICU placeholder variable names from a message string.
 * Supports simple placeholders like `{userName}` as well as formatted forms
 * like `{count, plural, one {# item} other {# items}}`.
 */
export function extractIcuVariables(message: string): string[] {
  const found = new Set<string>();
  const regex = /\{([a-zA-Z_][a-zA-Z0-9_]*)(?:,[^}]*)?\}/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(message)) !== null) {
    if (match[1]) {
      found.add(match[1]);
    }
  }
  return Array.from(found).sort();
}

/**
 * Extracts all unique, sorted ICU placeholder variable names across a map of
 * locale message entries.
 */
export function extractBundleIcuVariables(
  entries: Record<string, string>,
): string[] {
  const found = new Set<string>();
  for (const value of Object.values(entries)) {
    for (const variable of extractIcuVariables(value)) {
      found.add(variable);
    }
  }
  return Array.from(found).sort();
}

/**
 * Measures the real gzipped byte size of a serialized bundle payload.
 */
export function measureGzippedBundleBytes(payload: string | Buffer): number {
  const buf =
    typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  return zlib.gzipSync(buf).byteLength;
}

/**
 * Computes a real SHA-256 hex digest for a serialized bundle payload.
 */
export function computeBundleSha256(
  payload: string | Record<string, unknown>,
): string {
  const data =
    typeof payload === "string"
      ? payload
      : JSON.stringify(
          Object.keys(payload)
            .sort()
            .reduce<Record<string, unknown>>((acc, key) => {
              acc[key] = payload[key];
              return acc;
            }, {}),
        );
  return crypto.createHash("sha256").update(data, "utf8").digest("hex");
}

/**
 * Builds regional compliance headers and policy metadata for GDPR, DPDP, CCPA,
 * RTL, or GLOBAL bundles.
 */
export function buildRegionalCompliancePolicy(
  region: ComplianceRegion,
  locale: string,
): RegionalCompliancePolicy {
  const direction = detectTextDirection(locale);
  const rtlMirroringRequired = direction === "rtl" || region === "ME_RTL";

  switch (region) {
    case "EU_GDPR":
      return {
        region,
        frameworks: ["GDPR", "ePrivacy"],
        direction,
        headers: {
          "X-Compliance-Region": "EU_GDPR",
          "X-Compliance-Framework": "GDPR",
          "X-Content-Language": locale,
          "X-Text-Direction": direction,
          "X-Consent-Required": "explicit-opt-in",
          "X-Data-Residency": "eu-central",
        },
        requiresConsentBanner: true,
        dataResidencyNote:
          "EU/EEA personal data requires explicit GDPR opt-in consent and EU residency.",
        rtlMirroringRequired,
      };
    case "IN_DPDP":
      return {
        region,
        frameworks: ["DPDP"],
        direction,
        headers: {
          "X-Compliance-Region": "IN_DPDP",
          "X-Compliance-Framework": "DPDP",
          "X-Content-Language": locale,
          "X-Text-Direction": direction,
          "X-Consent-Required": "notice-and-consent",
          "X-Data-Residency": "in-south",
        },
        requiresConsentBanner: true,
        dataResidencyNote:
          "India DPDP Act requires clear multilingual privacy notice and verifiable consent.",
        rtlMirroringRequired,
      };
    case "US_CCPA":
      return {
        region,
        frameworks: ["CCPA", "CPRA"],
        direction,
        headers: {
          "X-Compliance-Region": "US_CCPA",
          "X-Compliance-Framework": "CCPA",
          "X-Content-Language": locale,
          "X-Text-Direction": direction,
          "X-Consent-Required": "opt-out-sale-sharing",
          "X-GPC-Honored": "true",
        },
        requiresConsentBanner: true,
        dataResidencyNote:
          "California CCPA/CPRA requires Do Not Sell or Share opt-out and honoring GPC signals.",
        rtlMirroringRequired,
      };
    case "ME_RTL":
      return {
        region,
        frameworks: ["RTL", "PDPL"],
        direction,
        headers: {
          "X-Compliance-Region": "ME_RTL",
          "X-Compliance-Framework": "RTL",
          "X-Content-Language": locale,
          "X-Text-Direction": direction,
          "X-RTL-Mirroring": "enabled",
          "X-Data-Residency": "me-central",
        },
        requiresConsentBanner: true,
        dataResidencyNote:
          "Middle East RTL pack enforces bidirectional layout mirroring and regional PDPL notices.",
        rtlMirroringRequired: true,
      };
    case "GLOBAL":
    default:
      return {
        region: "GLOBAL",
        frameworks: rtlMirroringRequired ? ["BASELINE", "RTL"] : ["BASELINE"],
        direction,
        headers: {
          "X-Compliance-Region": "GLOBAL",
          "X-Compliance-Framework": rtlMirroringRequired
            ? "BASELINE,RTL"
            : "BASELINE",
          "X-Content-Language": locale,
          "X-Text-Direction": direction,
          ...(rtlMirroringRequired ? { "X-RTL-Mirroring": "enabled" } : {}),
        },
        requiresConsentBanner: false,
        dataResidencyNote:
          "Global baseline localization bundle without jurisdiction-specific residency lock.",
        rtlMirroringRequired,
      };
  }
}

export interface CompiledLocaleArtifact {
  locale: string;
  direction: TextDirection;
  entryCount: number;
  gzipBytes: number;
  withinSla: boolean;
  sha256: string;
  icuVariables: string[];
  entries: Record<string, string>;
  compliancePolicy: RegionalCompliancePolicy;
}

/**
 * Compiles a locale message map into a verified artifact with RTL direction,
 * real gzip byte measurement (< 15 KB SLA), SHA-256 checksum, extracted ICU
 * variables, and regional compliance policy metadata.
 */
export function compileLocaleMessages(params: {
  locale: string;
  complianceRegion: ComplianceRegion;
  entries: Record<string, string>;
}): CompiledLocaleArtifact {
  const direction = detectTextDirection(params.locale);
  const sortedEntries: Record<string, string> = {};
  for (const key of Object.keys(params.entries).sort()) {
    sortedEntries[key] = params.entries[key]!;
  }
  const serialized = JSON.stringify(sortedEntries);
  const gzipBytes = measureGzippedBundleBytes(serialized);
  const sha256 = computeBundleSha256(serialized);
  const icuVariables = extractBundleIcuVariables(sortedEntries);
  const compliancePolicy = buildRegionalCompliancePolicy(
    params.complianceRegion,
    params.locale,
  );

  return {
    locale: params.locale,
    direction,
    entryCount: Object.keys(sortedEntries).length,
    gzipBytes,
    withinSla: gzipBytes < MAX_BUNDLE_GZIP_BYTES,
    sha256,
    icuVariables,
    entries: sortedEntries,
    compliancePolicy,
  };
}
