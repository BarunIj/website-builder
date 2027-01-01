import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  OptimisticLockError,
  type ProdDb,
  createProdSqliteDb,
} from "../../src/server/prod/db_repositories";
import {
  SbomAuditorNotFoundError,
  SbomAuditorValidationError,
  SbomScannerUnavailableError,
} from "./sbom_auditor_contracts";
import { SbomAuditorService } from "./sbom_auditor_service";

describe("R36-F73 SbomAuditorService", () => {
  let db: ProdDb;
  let clockMs: number;
  let service: SbomAuditorService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    clockMs = 1_760_000_000_000;
    service = new SbomAuditorService(db, () => {
      clockMs += 10;
      return clockMs;
    });
  });

  afterEach(() => {
    db.$client.close();
  });

  it("supports full CRUD lifecycle and soft delete", () => {
    const created = service.createAuditor("tenant-a", "actor-1", {
      name: "Primary Supply-Chain Gate",
    });

    expect(created.replayed).toBe(false);
    expect(created.record.version).toBe(1);
    expect(created.record.status).toBe("active");
    expect(created.record.payload.bannedLicenses).toEqual([
      "GPL-3.0-only",
      "AGPL-3.0-only",
      "SSPL-1.0",
    ]);
    expect(created.record.payload.cycloneDxSpecVersion).toBe("1.5");

    const fetched = service.getAuditor("tenant-a", created.record.id);
    expect(fetched?.id).toBe(created.record.id);

    const listed = service.listAuditors("tenant-a");
    expect(listed).toHaveLength(1);

    const updated = service.updateAuditor(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        name: "Strict Supply-Chain Gate",
        status: "paused",
        expectedVersion: 1,
      },
    );
    expect(updated.version).toBe(2);
    expect(updated.status).toBe("paused");
    expect(updated.payload.name).toBe("Strict Supply-Chain Gate");

    const deleted = service.deleteAuditor(
      "tenant-a",
      "actor-1",
      created.record.id,
    );
    expect(deleted).toBe(true);
    expect(service.getAuditor("tenant-a", created.record.id)).toBeNull();
    expect(service.listAuditors("tenant-a")).toHaveLength(0);
  });

  it("enforces idempotency on createAuditor", () => {
    const first = service.createAuditor(
      "tenant-a",
      "actor-1",
      { name: "Idempotent Gate" },
      "idem-key-001",
    );
    const second = service.createAuditor(
      "tenant-a",
      "actor-1",
      { name: "Idempotent Gate" },
      "idem-key-001",
    );

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(service.listAuditors("tenant-a")).toHaveLength(1);
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const { record } = service.createAuditor("tenant-a", "actor-1", {
      name: "Lock Test Gate",
    });

    service.updateAuditor("tenant-a", "actor-1", record.id, {
      name: "Updated Once",
      expectedVersion: 1,
    });

    expect(() =>
      service.updateAuditor("tenant-a", "actor-1", record.id, {
        name: "Stale Write",
        expectedVersion: 1,
      }),
    ).toThrow(OptimisticLockError);
  });

  it("isolates auditors and reports per tenant", () => {
    const { record } = service.createAuditor("tenant-a", "actor-a", {
      name: "Tenant A Gate",
    });

    expect(service.getAuditor("tenant-b", record.id)).toBeNull();
    expect(service.listAuditors("tenant-b")).toHaveLength(0);
    expect(service.deleteAuditor("tenant-b", "actor-b", record.id)).toBe(false);
    expect(() =>
      service.auditAndEmitSbom("tenant-b", "actor-b", record.id, {
        dependencies: [{ name: "zod", version: "3.23.8", license: "MIT" }],
      }),
    ).toThrow(SbomAuditorNotFoundError);
  });

  it("passes clean dependencies and emits a valid CycloneDX 1.5 BOM", () => {
    const { record } = service.createAuditor("tenant-a", "actor-1", {
      name: "Clean Audit Gate",
    });

    const result = service.auditAndEmitSbom("tenant-a", "actor-1", record.id, {
      projectName: "acme-storefront",
      dependencies: [
        {
          name: "zod",
          version: "3.23.8",
          license: "MIT",
          registryVerified: true,
        },
        {
          name: "@types/node",
          version: "22.10.0",
          license: "MIT",
          registryVerified: true,
        },
        { name: "lodash", version: "4.17.21", license: "MIT" },
      ],
    });

    expect(result.passed).toBe(true);
    expect(result.criticalCves).toBe(0);
    expect(result.bannedLicenses).toBe(0);
    expect(result.hallucinatedPackages).toBe(0);
    expect(result.findings).toHaveLength(0);

    expect(result.sbom.bomFormat).toBe("CycloneDX");
    expect(result.sbom.specVersion).toBe("1.5");
    expect(result.sbom.serialNumber).toMatch(/^urn:uuid:/);
    expect(result.sbom.components).toHaveLength(3);
    expect(result.sbom.components[0]?.purl).toBe("pkg:npm/zod@3.23.8");
    expect(result.sbom.components[0]?.hashes[0]?.alg).toBe("SHA-256");
    expect(result.sbom.components[0]?.hashes[0]?.content).toMatch(
      /^[a-f0-9]{64}$/,
    );
    expect(result.sbom.components[1]?.purl).toBe(
      "pkg:npm/%40types/node@22.10.0",
    );
    expect(result.sbomSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("blocks critical CVEs from built-in OSV advisories and passed knownCves", () => {
    const { record } = service.createAuditor("tenant-a", "actor-1", {
      name: "CVE Gate",
    });

    const result = service.auditAndEmitSbom("tenant-a", "actor-1", record.id, {
      dependencies: [
        { name: "lodash", version: "4.17.20", license: "MIT" },
        { name: "minimist", version: "1.2.5", license: "MIT" },
        { name: "event-stream", version: "3.3.6", license: "MIT" },
        {
          name: "express",
          version: "4.19.2",
          license: "MIT",
          knownCves: [{ id: "CVE-2026-99999", severity: "critical" }],
        },
      ],
    });

    expect(result.passed).toBe(false);
    expect(result.criticalCves).toBe(4);
    expect(result.sbom.vulnerabilities).toHaveLength(4);
    expect(result.findings.every((f) => f.kind === "critical_cve")).toBe(true);
  });

  it("blocks banned licenses", () => {
    const { record } = service.createAuditor("tenant-a", "actor-1", {
      name: "License Gate",
    });

    const result = service.auditAndEmitSbom("tenant-a", "actor-1", record.id, {
      dependencies: [
        { name: "copyleft-lib", version: "1.0.0", license: "GPL-3.0-only" },
        { name: "agpl-server", version: "2.1.0", license: "AGPL-3.0-only" },
      ],
    });

    expect(result.passed).toBe(false);
    expect(result.bannedLicenses).toBe(2);
    expect(result.criticalCves).toBe(0);
    expect(result.hallucinatedPackages).toBe(0);
  });

  it("detects hallucinated or unverified npm packages", () => {
    const { record } = service.createAuditor("tenant-a", "actor-1", {
      name: "Registry Verify Gate",
    });

    const result = service.auditAndEmitSbom("tenant-a", "actor-1", record.id, {
      dependencies: [
        {
          name: "react-magic-table",
          version: "1.0.0",
          license: "MIT",
          registryVerified: false,
        },
        {
          name: "ai-generated-fast-router",
          version: "0.1.0",
          license: "MIT",
        },
      ],
    });

    expect(result.passed).toBe(false);
    expect(result.hallucinatedPackages).toBe(2);
    expect(
      result.findings.every((f) => f.kind === "hallucinated_package"),
    ).toBe(true);
  });

  it("records immutable SBOM audit reports in the report ledger", () => {
    const { record } = service.createAuditor("tenant-a", "actor-1", {
      name: "Ledger Gate",
    });

    const first = service.auditAndEmitSbom("tenant-a", "actor-1", record.id, {
      dependencies: [{ name: "zod", version: "3.23.8", license: "MIT" }],
    });
    const second = service.auditAndEmitSbom("tenant-a", "actor-1", record.id, {
      dependencies: [{ name: "lodash", version: "4.17.15", license: "MIT" }],
    });

    const reports = service.listReports("tenant-a", record.id);
    expect(reports).toHaveLength(2);
    expect(reports[0]?.id).toBe(second.reportId);
    expect(reports[0]?.passed).toBe(0);
    expect(reports[0]?.criticalCves).toBe(1);
    expect(reports[1]?.id).toBe(first.reportId);
    expect(reports[1]?.passed).toBe(1);
    expect(reports[1]?.sbomSha256).toBe(first.sbomSha256);

    const otherTenantReports = service.listReports("tenant-b", record.id);
    expect(otherTenantReports).toHaveLength(0);
  });

  it("opens circuit breaker after repeated scanner outages and validates inputs", () => {
    expect(() =>
      service.createAuditor("tenant-a", "actor-1", { name: "" }),
    ).toThrow(SbomAuditorValidationError);

    const { record } = service.createAuditor("tenant-a", "actor-1", {
      name: "Resilience Gate",
    });

    for (let i = 0; i < 5; i += 1) {
      expect(() =>
        service.auditAndEmitSbom("tenant-a", "actor-1", record.id, {
          dependencies: [{ name: "zod", version: "3.23.8", license: "MIT" }],
          simulateScannerOutage: true,
        }),
      ).toThrow(SbomScannerUnavailableError);
    }

    expect(() =>
      service.auditAndEmitSbom("tenant-a", "actor-1", record.id, {
        dependencies: [{ name: "zod", version: "3.23.8", license: "MIT" }],
      }),
    ).toThrow(SbomScannerUnavailableError);
  });
});
