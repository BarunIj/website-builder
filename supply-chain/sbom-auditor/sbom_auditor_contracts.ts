import { z } from "zod";

export const DEFAULT_BANNED_LICENSES = [
  "GPL-3.0-only",
  "AGPL-3.0-only",
  "SSPL-1.0",
] as const;

export const SbomAuditorStatusSchema = z.enum(["active", "paused", "archived"]);
export type SbomAuditorStatus = z.infer<typeof SbomAuditorStatusSchema>;

export const CveSeveritySchema = z.enum(["critical", "high", "medium", "low"]);
export type CveSeverity = z.infer<typeof CveSeveritySchema>;

export const CycloneDxSpecVersionSchema = z.enum(["1.4", "1.5", "1.6"]);
export type CycloneDxSpecVersion = z.infer<typeof CycloneDxSpecVersionSchema>;

export const CreateSbomAuditorSchema = z.object({
  name: z.string().trim().min(1).max(160),
  bannedLicenses: z
    .array(z.string().trim().min(1).max(80))
    .default([...DEFAULT_BANNED_LICENSES]),
  blockOnCriticalCve: z.boolean().default(true),
  verifyRegistryExistence: z.boolean().default(true),
  cycloneDxSpecVersion: CycloneDxSpecVersionSchema.default("1.5"),
});
export type CreateSbomAuditorInput = z.input<typeof CreateSbomAuditorSchema>;
export type ParsedCreateSbomAuditorInput = z.infer<
  typeof CreateSbomAuditorSchema
>;

export const UpdateSbomAuditorSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  bannedLicenses: z.array(z.string().trim().min(1).max(80)).optional(),
  blockOnCriticalCve: z.boolean().optional(),
  verifyRegistryExistence: z.boolean().optional(),
  cycloneDxSpecVersion: CycloneDxSpecVersionSchema.optional(),
  status: SbomAuditorStatusSchema.optional(),
  expectedVersion: z.number().int().positive(),
});
export type UpdateSbomAuditorInput = z.input<typeof UpdateSbomAuditorSchema>;
export type ParsedUpdateSbomAuditorInput = z.infer<
  typeof UpdateSbomAuditorSchema
>;

export const KnownCveSchema = z.object({
  id: z.string().trim().min(1).max(100),
  severity: CveSeveritySchema,
});
export type KnownCve = z.infer<typeof KnownCveSchema>;

export const DependencyEntrySchema = z.object({
  name: z.string().trim().min(1).max(214),
  version: z.string().trim().min(1).max(64),
  license: z.string().trim().min(1).max(100).optional(),
  registryVerified: z.boolean().optional(),
  knownCves: z.array(KnownCveSchema).optional(),
});
export type DependencyEntry = z.infer<typeof DependencyEntrySchema>;

export const AuditDependenciesSchema = z.object({
  projectName: z.string().trim().min(1).max(160).default("generated-app"),
  dependencies: z.array(DependencyEntrySchema).min(1).max(1000),
  simulateScannerOutage: z.boolean().optional(),
});
export type AuditDependenciesInput = z.input<typeof AuditDependenciesSchema>;
export type ParsedAuditDependenciesInput = z.infer<
  typeof AuditDependenciesSchema
>;

export interface SbomAuditorPayload {
  name: string;
  bannedLicenses: string[];
  blockOnCriticalCve: boolean;
  verifyRegistryExistence: boolean;
  cycloneDxSpecVersion: CycloneDxSpecVersion;
  lastAuditAt: number | null;
  totalAudits: number;
  lastReportSha256: string | null;
}

export interface AuditFinding {
  packageName: string;
  version: string;
  kind: "critical_cve" | "high_cve" | "banned_license" | "hallucinated_package";
  advisoryId?: string;
  severity: "critical" | "high" | "medium";
  message: string;
}

export interface CycloneDxComponent {
  type: "library";
  "bom-ref": string;
  name: string;
  version: string;
  purl: string;
  hashes: Array<{ alg: "SHA-256"; content: string }>;
  licenses?: Array<{ license: { id: string } }>;
}

export interface CycloneDxVulnerability {
  id: string;
  source: { name: string };
  ratings: Array<{ severity: CveSeverity }>;
  affects: Array<{ ref: string }>;
  description: string;
}

export interface CycloneDxBom {
  bomFormat: "CycloneDX";
  specVersion: CycloneDxSpecVersion;
  serialNumber: string;
  version: number;
  metadata: {
    timestamp: string;
    component: {
      type: "application";
      name: string;
    };
  };
  components: CycloneDxComponent[];
  vulnerabilities: CycloneDxVulnerability[];
}

export interface SbomAuditResult {
  reportId: string;
  auditorId: string;
  projectName: string;
  packageCount: number;
  criticalCves: number;
  bannedLicenses: number;
  hallucinatedPackages: number;
  passed: boolean;
  findings: AuditFinding[];
  sbom: CycloneDxBom;
  sbomSha256: string;
  latencyMs: number;
  createdAt: number;
}

export class SbomAuditorNotFoundError extends Error {
  readonly code = "SBOM_AUDITOR_NOT_FOUND";
  readonly statusCode = 404;

  constructor(auditorId: string) {
    super(`SBOM auditor not found: ${auditorId}`);
    this.name = "SbomAuditorNotFoundError";
  }
}

export class SbomAuditorValidationError extends Error {
  readonly code = "SBOM_AUDITOR_VALIDATION_ERROR";
  readonly statusCode = 400;
  readonly issues?: z.ZodIssue[];

  constructor(message: string, issues?: z.ZodIssue[]) {
    super(message);
    this.name = "SbomAuditorValidationError";
    this.issues = issues;
  }
}

export class SbomScannerUnavailableError extends Error {
  readonly code = "SBOM_SCANNER_UNAVAILABLE";
  readonly statusCode = 503;

  constructor(message: string) {
    super(message);
    this.name = "SbomScannerUnavailableError";
  }
}
