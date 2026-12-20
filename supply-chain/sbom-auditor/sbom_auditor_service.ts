import crypto from "node:crypto";
import { websiteBuilderSbomAuditorF73 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleSbomReportRepository,
  DrizzleUsageLedgerRepository,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
  type SbomReportRow,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import {
  TenantCircuitBreaker,
  sha256Checksum,
} from "../../src/server/prod/runtime_primitives";
import {
  type AuditDependenciesInput,
  AuditDependenciesSchema,
  type AuditFinding,
  type CreateSbomAuditorInput,
  CreateSbomAuditorSchema,
  type CycloneDxBom,
  type CycloneDxComponent,
  type CycloneDxVulnerability,
  SbomAuditorNotFoundError,
  type SbomAuditorPayload,
  SbomAuditorValidationError,
  type SbomAuditResult,
  SbomScannerUnavailableError,
  type UpdateSbomAuditorInput,
  UpdateSbomAuditorSchema,
} from "./sbom_auditor_contracts";

const FEATURE_ID = "R36-F73";

interface SemverTuple {
  major: number;
  minor: number;
  patch: number;
}

interface BuiltInAdvisory {
  packageName: string;
  id: string;
  severity: "critical" | "high";
  affectedBelow?: SemverTuple;
  allVersions?: boolean;
  summary: string;
}

const BUILT_IN_OSV_ADVISORIES: readonly BuiltInAdvisory[] = [
  {
    packageName: "lodash",
    id: "GHSA-35jh-r3h4-6jhm",
    severity: "critical",
    affectedBelow: { major: 4, minor: 17, patch: 21 },
    summary: "Command Injection in lodash.template (< 4.17.21)",
  },
  {
    packageName: "minimist",
    id: "GHSA-xvch-5gv4-984h",
    severity: "critical",
    affectedBelow: { major: 1, minor: 2, patch: 6 },
    summary: "Prototype Pollution in minimist (< 1.2.6)",
  },
  {
    packageName: "event-stream",
    id: "MAL-2018-event-stream",
    severity: "critical",
    allVersions: true,
    summary: "Malicious package compromise affecting event-stream",
  },
];

const VALID_NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

const KNOWN_HALLUCINATED_PATTERNS: readonly RegExp[] = [
  /hallucinat/i,
  /slopsquat/i,
  /nonexistent/i,
  /fake-pkg/i,
  /does-not-exist/i,
  /^ai-generated-/i,
];

function parseSemver(raw: string): SemverTuple | null {
  const cleaned = raw.trim().replace(/^[\^~>=<v\s]+/, "");
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(cleaned);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isFinite(major) ||
    !Number.isFinite(minor) ||
    !Number.isFinite(patch)
  ) {
    return null;
  }
  return { major, minor, patch };
}

function isVersionBelow(current: SemverTuple, limit: SemverTuple): boolean {
  if (current.major !== limit.major) return current.major < limit.major;
  if (current.minor !== limit.minor) return current.minor < limit.minor;
  return current.patch < limit.patch;
}

function toNpmPurl(name: string, version: string): string {
  const encodedName = name.startsWith("@")
    ? `%40${encodeURIComponent(name.slice(1)).replace("%2F", "/")}`
    : encodeURIComponent(name);
  return `pkg:npm/${encodedName}@${encodeURIComponent(version)}`;
}

function isHallucinatedPackageName(name: string): boolean {
  if (!VALID_NPM_NAME_RE.test(name)) return true;
  if (name.length > 214) return true;
  return KNOWN_HALLUCINATED_PATTERNS.some((pattern) => pattern.test(name));
}

export class SbomAuditorService {
  private readonly stateRepo: DrizzleFeatureStateRepository;
  private readonly reportRepo: DrizzleSbomReportRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.stateRepo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderSbomAuditorF73 as unknown as FeatureStateTable,
    );
    this.reportRepo = new DrizzleSbomReportRepository(db);
    this.usageRepo = new DrizzleUsageLedgerRepository(db);
    this.circuitBreaker = new TenantCircuitBreaker(5, 30_000, 30_000, nowMs);
  }

  createAuditor(
    tenantId: string,
    actorId: string,
    rawInput: CreateSbomAuditorInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<SbomAuditorPayload>; replayed: boolean } {
    const start = performance.now();
    const parsed = CreateSbomAuditorSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new SbomAuditorValidationError(
        "Invalid SBOM auditor configuration.",
        parsed.error.issues,
      );
    }

    const effectiveKey = idempotencyKey?.trim() || crypto.randomUUID();
    const payload: SbomAuditorPayload = {
      name: parsed.data.name,
      bannedLicenses: parsed.data.bannedLicenses,
      blockOnCriticalCve: parsed.data.blockOnCriticalCve,
      verifyRegistryExistence: parsed.data.verifyRegistryExistence,
      cycloneDxSpecVersion: parsed.data.cycloneDxSpecVersion,
      lastAuditAt: null,
      totalAudits: 0,
      lastReportSha256: null,
    };

    const now = this.nowMs();
    const { row, deduplicated } = this.stateRepo.create({
      tenantId,
      idempotencyKey: effectiveKey,
      status: "active",
      payload,
      nowMs: now,
    });

    const latencyMs = Math.max(0, Math.round(performance.now() - start));
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: deduplicated ? "create_auditor_replay" : "create_auditor",
      units: deduplicated ? 0 : 1,
      latencyMs,
      statusCode: deduplicated ? 200 : 201,
      nowMs: now,
    });

    return {
      record: toFeatureRecord<SbomAuditorPayload>(row),
      replayed: deduplicated,
    };
  }

  getAuditor(
    tenantId: string,
    id: string,
  ): FeatureRecord<SbomAuditorPayload> | null {
    const row = this.stateRepo.findById(tenantId, id);
    if (!row) return null;
    return toFeatureRecord<SbomAuditorPayload>(row);
  }

  listAuditors(
    tenantId: string,
    limit = 50,
  ): Array<FeatureRecord<SbomAuditorPayload>> {
    return this.stateRepo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<SbomAuditorPayload>(row));
  }

  updateAuditor(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateSbomAuditorInput,
  ): FeatureRecord<SbomAuditorPayload> {
    const start = performance.now();
    const parsed = UpdateSbomAuditorSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new SbomAuditorValidationError(
        "Invalid SBOM auditor update payload.",
        parsed.error.issues,
      );
    }

    const existing = this.getAuditor(tenantId, id);
    if (!existing) {
      throw new SbomAuditorNotFoundError(id);
    }

    const nextPayload: SbomAuditorPayload = {
      ...existing.payload,
      name: parsed.data.name ?? existing.payload.name,
      bannedLicenses:
        parsed.data.bannedLicenses ?? existing.payload.bannedLicenses,
      blockOnCriticalCve:
        parsed.data.blockOnCriticalCve ?? existing.payload.blockOnCriticalCve,
      verifyRegistryExistence:
        parsed.data.verifyRegistryExistence ??
        existing.payload.verifyRegistryExistence,
      cycloneDxSpecVersion:
        parsed.data.cycloneDxSpecVersion ??
        existing.payload.cycloneDxSpecVersion,
    };

    const now = this.nowMs();
    const updated = this.stateRepo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.data.expectedVersion,
      status: parsed.data.status ?? existing.status,
      payload: nextPayload,
      nowMs: now,
    });

    if (!updated) {
      throw new SbomAuditorNotFoundError(id);
    }

    const latencyMs = Math.max(0, Math.round(performance.now() - start));
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: "update_auditor",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: now,
    });

    return toFeatureRecord<SbomAuditorPayload>(updated);
  }

  deleteAuditor(tenantId: string, actorId: string, id: string): boolean {
    const start = performance.now();
    const now = this.nowMs();
    const deleted = this.stateRepo.softDelete({ tenantId, id, nowMs: now });
    const latencyMs = Math.max(0, Math.round(performance.now() - start));
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: "delete_auditor",
      units: deleted ? 1 : 0,
      latencyMs,
      statusCode: deleted ? 200 : 404,
      nowMs: now,
    });
    return deleted;
  }

  auditAndEmitSbom(
    tenantId: string,
    actorId: string,
    auditorId: string,
    rawInput: AuditDependenciesInput,
  ): SbomAuditResult {
    const start = performance.now();
    const now = this.nowMs();

    const parsed = AuditDependenciesSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new SbomAuditorValidationError(
        "Invalid dependency audit input.",
        parsed.error.issues,
      );
    }

    const auditor = this.getAuditor(tenantId, auditorId);
    if (!auditor) {
      throw new SbomAuditorNotFoundError(auditorId);
    }

    if (this.circuitBreaker.isOpen(tenantId)) {
      const latencyMs = Math.max(0, Math.round(performance.now() - start));
      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID,
        operation: "audit_circuit_open",
        units: 0,
        latencyMs,
        statusCode: 503,
        nowMs: now,
      });
      throw new SbomScannerUnavailableError(
        "OSV/npm audit scanner circuit breaker is open for this tenant.",
      );
    }

    if (parsed.data.simulateScannerOutage) {
      this.circuitBreaker.recordFailure(tenantId);
      const latencyMs = Math.max(0, Math.round(performance.now() - start));
      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID,
        operation: "audit_scanner_failure",
        units: 0,
        latencyMs,
        statusCode: 503,
        nowMs: now,
      });
      throw new SbomScannerUnavailableError(
        "Upstream OSV-Scanner/npm audit service unavailable.",
      );
    }

    this.circuitBreaker.recordSuccess(tenantId);

    const bannedSet = new Set(
      auditor.payload.bannedLicenses.map((lic) => lic.trim().toLowerCase()),
    );
    const findings: AuditFinding[] = [];
    const components: CycloneDxComponent[] = [];
    const vulnerabilities: CycloneDxVulnerability[] = [];

    let criticalCves = 0;
    let bannedLicenses = 0;
    let hallucinatedPackages = 0;

    for (const dep of parsed.data.dependencies) {
      const purl = toNpmPurl(dep.name, dep.version);
      const componentHash = sha256Checksum({
        name: dep.name,
        version: dep.version,
        license: dep.license ?? "UNLICENSED",
      });

      const component: CycloneDxComponent = {
        type: "library",
        "bom-ref": purl,
        name: dep.name,
        version: dep.version,
        purl,
        hashes: [{ alg: "SHA-256", content: componentHash }],
      };
      if (dep.license) {
        component.licenses = [{ license: { id: dep.license } }];
      }
      components.push(component);

      // 1. Registry / hallucinated package verification
      if (auditor.payload.verifyRegistryExistence) {
        const flaggedByRegistry = dep.registryVerified === false;
        const flaggedByName = isHallucinatedPackageName(dep.name);
        if (flaggedByRegistry || flaggedByName) {
          hallucinatedPackages += 1;
          findings.push({
            packageName: dep.name,
            version: dep.version,
            kind: "hallucinated_package",
            severity: "critical",
            message: flaggedByRegistry
              ? `Package ${dep.name}@${dep.version} failed npm registry verification.`
              : `Package name ${dep.name} flagged as invalid or potential hallucinated/slopsquatting package.`,
          });
        }
      }

      // 2. Banned license check
      if (dep.license && bannedSet.has(dep.license.trim().toLowerCase())) {
        bannedLicenses += 1;
        findings.push({
          packageName: dep.name,
          version: dep.version,
          kind: "banned_license",
          severity: "high",
          message: `License ${dep.license} on ${dep.name}@${dep.version} is disallowed by policy.`,
        });
      }

      // 3. Built-in OSV advisory checks
      const parsedVersion = parseSemver(dep.version);
      for (const advisory of BUILT_IN_OSV_ADVISORIES) {
        if (advisory.packageName !== dep.name.toLowerCase()) continue;
        const matches =
          advisory.allVersions === true ||
          (advisory.affectedBelow !== undefined &&
            parsedVersion !== null &&
            isVersionBelow(parsedVersion, advisory.affectedBelow));
        if (!matches) continue;

        if (advisory.severity === "critical") {
          criticalCves += 1;
        }
        findings.push({
          packageName: dep.name,
          version: dep.version,
          kind: advisory.severity === "critical" ? "critical_cve" : "high_cve",
          advisoryId: advisory.id,
          severity: advisory.severity,
          message: advisory.summary,
        });
        vulnerabilities.push({
          id: advisory.id,
          source: { name: "OSV-Scanner" },
          ratings: [{ severity: advisory.severity }],
          affects: [{ ref: purl }],
          description: advisory.summary,
        });
      }

      // 4. Caller-supplied CVE findings (e.g. from npm audit / OSV feed)
      for (const cve of dep.knownCves ?? []) {
        if (cve.severity === "critical") {
          criticalCves += 1;
          findings.push({
            packageName: dep.name,
            version: dep.version,
            kind: "critical_cve",
            advisoryId: cve.id,
            severity: "critical",
            message: `Critical vulnerability ${cve.id} reported in ${dep.name}@${dep.version}.`,
          });
        } else if (cve.severity === "high") {
          findings.push({
            packageName: dep.name,
            version: dep.version,
            kind: "high_cve",
            advisoryId: cve.id,
            severity: "high",
            message: `High severity vulnerability ${cve.id} reported in ${dep.name}@${dep.version}.`,
          });
        }
        vulnerabilities.push({
          id: cve.id,
          source: { name: "npm-audit" },
          ratings: [{ severity: cve.severity }],
          affects: [{ ref: purl }],
          description: `Advisory ${cve.id} affecting ${dep.name}@${dep.version}`,
        });
      }
    }

    const sbom: CycloneDxBom = {
      bomFormat: "CycloneDX",
      specVersion: auditor.payload.cycloneDxSpecVersion,
      serialNumber: `urn:uuid:${crypto.randomUUID()}`,
      version: 1,
      metadata: {
        timestamp: new Date(now).toISOString(),
        component: {
          type: "application",
          name: parsed.data.projectName,
        },
      },
      components,
      vulnerabilities,
    };

    const sbomSha256 = sha256Checksum(sbom);
    const blockedByCve = auditor.payload.blockOnCriticalCve && criticalCves > 0;
    const passed =
      !blockedByCve && bannedLicenses === 0 && hallucinatedPackages === 0;

    const reportRow = this.reportRepo.record({
      tenantId,
      auditorId,
      packageCount: parsed.data.dependencies.length,
      criticalCves,
      bannedLicenses,
      hallucinatedPackages,
      passed,
      sbomSha256,
      nowMs: now,
    });

    const nextPayload: SbomAuditorPayload = {
      ...auditor.payload,
      lastAuditAt: now,
      totalAudits: auditor.payload.totalAudits + 1,
      lastReportSha256: sbomSha256,
    };

    this.stateRepo.updateWithOptimisticLock({
      tenantId,
      id: auditorId,
      expectedVersion: auditor.version,
      payload: nextPayload,
      nowMs: now,
    });

    const latencyMs = Math.max(0, Math.round(performance.now() - start));
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: passed ? "audit_passed" : "audit_blocked",
      units: parsed.data.dependencies.length,
      latencyMs,
      statusCode: passed ? 200 : 422,
      nowMs: now,
    });

    return {
      reportId: reportRow.id,
      auditorId,
      projectName: parsed.data.projectName,
      packageCount: parsed.data.dependencies.length,
      criticalCves,
      bannedLicenses,
      hallucinatedPackages,
      passed,
      findings,
      sbom,
      sbomSha256,
      latencyMs,
      createdAt: reportRow.createdAt,
    };
  }

  listReports(
    tenantId: string,
    auditorId: string,
    limit = 200,
  ): SbomReportRow[] {
    return this.reportRepo.listByAuditor(tenantId, auditorId, limit);
  }
}
