import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  RebacTemplateNotFoundError,
  RebacTemplateValidationError,
} from "./rebac_template_governance_contracts";
import { RebacTemplateGovernanceService } from "./rebac_template_governance_service";

const SAMPLE_REGIONS = [
  {
    regionId: "auth-shell",
    label: "Enterprise SSO Header",
    content: "<AuthShell provider='saml' enforceMfa={true} />",
  },
  {
    regionId: "compliance-footer",
    label: "SOC2 & Privacy Footer",
    content: "<ComplianceFooter policy='SOC2-TypeII' />",
  },
];

describe("RebacTemplateGovernanceService (R36-F74)", () => {
  let db: ProdDb;
  let clock = 1_700_000_000_000;
  let service: RebacTemplateGovernanceService;

  beforeEach(() => {
    clock = 1_700_000_000_000;
    db = createProdSqliteDb(":memory:");
    service = new RebacTemplateGovernanceService(db, () => {
      clock += 10;
      return clock;
    });
  });

  afterEach(() => {
    db.$client.close();
  });

  it("supports full CRUD lifecycle and recomputes hashes when lockedRegions change", () => {
    const created = service.createTemplate("tenant-a", "actor-1", {
      name: "Enterprise Portal Starter",
      orgId: "org-acme",
      allowedRoles: ["admin", "editor"],
      lockedRegions: SAMPLE_REGIONS,
    });

    expect(created.replayed).toBe(false);
    expect(created.record.status).toBe("active");
    expect(created.record.version).toBe(1);
    expect(created.record.payload.orgId).toBe("org-acme");
    expect(created.record.payload.shellHashSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(
      Object.keys(created.record.payload.lockedRegionHashes).sort(),
    ).toEqual(["auth-shell", "compliance-footer"]);

    const fetched = service.getTemplate("tenant-a", created.record.id);
    expect(fetched).not.toBeNull();
    expect(fetched?.id).toBe(created.record.id);

    const listed = service.listTemplates("tenant-a");
    expect(listed).toHaveLength(1);

    const updatedRegions = [
      SAMPLE_REGIONS[0],
      {
        regionId: "compliance-footer",
        label: "SOC2 & Privacy Footer v2",
        content: "<ComplianceFooter policy='SOC2-TypeII' gdpr={true} />",
      },
    ];

    const updated = service.updateTemplate(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        name: "Enterprise Portal Starter v2",
        status: "paused",
        lockedRegions: updatedRegions,
        expectedVersion: 1,
      },
    );

    expect(updated.version).toBe(2);
    expect(updated.status).toBe("paused");
    expect(updated.name).toBe("Enterprise Portal Starter v2");
    expect(updated.payload.shellHashSha256).not.toBe(
      created.record.payload.shellHashSha256,
    );
    expect(updated.payload.lockedRegionHashes["auth-shell"]).toBe(
      created.record.payload.lockedRegionHashes["auth-shell"],
    );
    expect(updated.payload.lockedRegionHashes["compliance-footer"]).not.toBe(
      created.record.payload.lockedRegionHashes["compliance-footer"],
    );

    const deleted = service.deleteTemplate(
      "tenant-a",
      "actor-1",
      created.record.id,
    );
    expect(deleted).toBe(true);
    expect(service.getTemplate("tenant-a", created.record.id)).toBeNull();
    expect(service.listTemplates("tenant-a")).toHaveLength(0);
  });

  it("replays idempotent template creations without duplicating rows", () => {
    const first = service.createTemplate(
      "tenant-a",
      "actor-1",
      {
        name: "Idempotent Starter",
        lockedRegions: SAMPLE_REGIONS,
      },
      "idem-key-001",
    );
    const second = service.createTemplate(
      "tenant-a",
      "actor-1",
      {
        name: "Idempotent Starter",
        lockedRegions: SAMPLE_REGIONS,
      },
      "idem-key-001",
    );

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(service.listTemplates("tenant-a")).toHaveLength(1);
  });

  it("enforces optimistic locking on updates", () => {
    const created = service.createTemplate("tenant-a", "actor-1", {
      name: "Locked Version Starter",
      lockedRegions: SAMPLE_REGIONS,
    });

    service.updateTemplate("tenant-a", "actor-1", created.record.id, {
      name: "Updated Name",
      expectedVersion: 1,
    });

    expect(() =>
      service.updateTemplate("tenant-a", "actor-1", created.record.id, {
        name: "Stale Write",
        expectedVersion: 1,
      }),
    ).toThrow(OptimisticLockError);
  });

  it("isolates templates and governance check logs across tenants", () => {
    const created = service.createTemplate("tenant-a", "actor-a", {
      name: "Tenant A Shell",
      lockedRegions: SAMPLE_REGIONS,
    });

    expect(service.getTemplate("tenant-b", created.record.id)).toBeNull();
    expect(service.listTemplates("tenant-b")).toHaveLength(0);
    expect(
      service.deleteTemplate("tenant-b", "actor-b", created.record.id),
    ).toBe(false);

    expect(() =>
      service.updateTemplate("tenant-b", "actor-b", created.record.id, {
        name: "Hijack",
        expectedVersion: 1,
      }),
    ).toThrow(RebacTemplateNotFoundError);

    expect(() =>
      service.verifyGovernance("tenant-b", "actor-b", created.record.id, {
        actorRole: "admin",
        submittedRegions: SAMPLE_REGIONS.map(({ regionId, content }) => ({
          regionId,
          content,
        })),
      }),
    ).toThrow(RebacTemplateNotFoundError);

    service.verifyGovernance("tenant-a", "actor-a", created.record.id, {
      actorRole: "admin",
      submittedRegions: SAMPLE_REGIONS.map(({ regionId, content }) => ({
        regionId,
        content,
      })),
    });

    expect(service.listChecks("tenant-a", created.record.id)).toHaveLength(1);
    expect(service.listChecks("tenant-b", created.record.id)).toHaveLength(0);
  });

  it("allows intact locked shell for an authorized role", () => {
    const created = service.createTemplate("tenant-a", "actor-1", {
      name: "Verified Shell",
      allowedRoles: ["admin", "compliance-officer"],
      lockedRegions: SAMPLE_REGIONS,
    });

    const result = service.verifyGovernance(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        actorRole: "compliance-officer",
        submittedRegions: SAMPLE_REGIONS.map(({ regionId, content }) => ({
          regionId,
          content,
        })),
      },
    );

    expect(result.allowed).toBe(true);
    expect(result.roleAllowed).toBe(true);
    expect(result.lockedShellIntact).toBe(true);
    expect(result.bypassAttempted).toBe(false);
    expect(result.mismatchedRegions).toEqual([]);
    expect(result.missingRegions).toEqual([]);
    expect(result.bypassMarkersFound).toEqual([]);
    expect(result.actualShellHashSha256).toBe(result.expectedShellHashSha256);
    expect(result.check.allowed).toBe(1);
    expect(result.check.lockedShellIntact).toBe(1);
    expect(result.check.bypassAttempted).toBe(0);
  });

  it("fails CI hash verification when a locked region is tampered or missing", () => {
    const created = service.createTemplate("tenant-a", "actor-1", {
      name: "Tamper Test Shell",
      lockedRegions: SAMPLE_REGIONS,
    });

    const tampered = service.verifyGovernance(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        actorRole: "admin",
        submittedRegions: [
          {
            regionId: "auth-shell",
            content: "<AuthShell provider='saml' enforceMfa={false} />",
          },
          {
            regionId: "compliance-footer",
            content: SAMPLE_REGIONS[1].content,
          },
        ],
      },
    );

    expect(tampered.allowed).toBe(false);
    expect(tampered.roleAllowed).toBe(true);
    expect(tampered.lockedShellIntact).toBe(false);
    expect(tampered.mismatchedRegions).toEqual(["auth-shell"]);
    expect(tampered.actualShellHashSha256).not.toBe(
      tampered.expectedShellHashSha256,
    );
    expect(tampered.check.allowed).toBe(0);
    expect(tampered.check.lockedShellIntact).toBe(0);

    const missing = service.verifyGovernance(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        actorRole: "admin",
        submittedRegions: [
          {
            regionId: "auth-shell",
            content: SAMPLE_REGIONS[0].content,
          },
        ],
      },
    );

    expect(missing.allowed).toBe(false);
    expect(missing.lockedShellIntact).toBe(false);
    expect(missing.missingRegions).toEqual(["compliance-footer"]);
  });

  it("denies unauthorized roles even when locked shell is intact", () => {
    const created = service.createTemplate("tenant-a", "actor-1", {
      name: "RBAC Shell",
      allowedRoles: ["admin"],
      lockedRegions: SAMPLE_REGIONS,
    });

    const result = service.verifyGovernance(
      "tenant-a",
      "actor-2",
      created.record.id,
      {
        actorRole: "viewer",
        submittedRegions: SAMPLE_REGIONS.map(({ regionId, content }) => ({
          regionId,
          content,
        })),
      },
    );

    expect(result.allowed).toBe(false);
    expect(result.roleAllowed).toBe(false);
    expect(result.lockedShellIntact).toBe(true);
    expect(result.bypassAttempted).toBe(false);
    expect(result.check.allowed).toBe(0);
  });

  it("flags and blocks AST bypass attempts via marker or flag", () => {
    const created = service.createTemplate("tenant-a", "actor-1", {
      name: "Bypass Guard Shell",
      lockedRegions: SAMPLE_REGIONS,
    });

    const flagged = service.verifyGovernance(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        actorRole: "admin",
        submittedRegions: SAMPLE_REGIONS.map(({ regionId, content }) => ({
          regionId,
          content,
        })),
        astBypassMarkerDetected: true,
      },
    );

    expect(flagged.allowed).toBe(false);
    expect(flagged.bypassAttempted).toBe(true);
    expect(flagged.check.bypassAttempted).toBe(1);

    const markerResult = service.verifyGovernance(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        actorRole: "admin",
        submittedRegions: [
          {
            regionId: "auth-shell",
            content: `${SAMPLE_REGIONS[0].content} // @ts-ignore-lock`,
          },
          {
            regionId: "compliance-footer",
            content: SAMPLE_REGIONS[1].content,
          },
        ],
      },
    );

    expect(markerResult.allowed).toBe(false);
    expect(markerResult.bypassAttempted).toBe(true);
    expect(markerResult.bypassMarkersFound).toContain("@ts-ignore-lock");
    expect(markerResult.check.bypassAttempted).toBe(1);
  });

  it("appends immutable check records to the governance ledger", () => {
    const created = service.createTemplate("tenant-a", "actor-1", {
      name: "Ledger Shell",
      lockedRegions: SAMPLE_REGIONS,
    });

    service.verifyGovernance("tenant-a", "actor-1", created.record.id, {
      actorRole: "admin",
      submittedRegions: SAMPLE_REGIONS.map(({ regionId, content }) => ({
        regionId,
        content,
      })),
    });
    service.verifyGovernance("tenant-a", "actor-2", created.record.id, {
      actorRole: "viewer",
      submittedRegions: SAMPLE_REGIONS.map(({ regionId, content }) => ({
        regionId,
        content,
      })),
    });
    service.verifyGovernance("tenant-a", "actor-3", created.record.id, {
      actorRole: "admin",
      submittedRegions: [],
      astBypassMarkerDetected: true,
    });

    const checks = service.listChecks("tenant-a", created.record.id);
    expect(checks).toHaveLength(3);
    expect(checks[0].bypassAttempted).toBe(1);
    expect(checks[1].actorRole).toBe("viewer");
    expect(checks[2].allowed).toBe(1);
  });

  it("throws RebacTemplateValidationError for invalid inputs and duplicate regionIds", () => {
    expect(() =>
      service.createTemplate("tenant-a", "actor-1", {
        name: "Empty Regions",
        lockedRegions: [],
      }),
    ).toThrow(RebacTemplateValidationError);

    expect(() =>
      service.createTemplate("tenant-a", "actor-1", {
        name: "Dup Regions",
        lockedRegions: [SAMPLE_REGIONS[0], SAMPLE_REGIONS[0]],
      }),
    ).toThrow(RebacTemplateValidationError);
  });
});
