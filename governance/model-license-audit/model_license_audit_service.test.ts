import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import { ModelLicenseAuditNotFoundError } from "./model_license_audit_contracts";
import {
  ModelLicenseAuditService,
  OptimisticLockError,
} from "./model_license_audit_service";

function makeSvc() {
  const db = createProdSqliteDb(":memory:");
  let clock = 1_700_000_000_000;
  return new ModelLicenseAuditService(db, () => {
    clock += 10;
    return clock;
  });
}

describe("R36-F79 ModelLicenseAuditService", () => {
  it("approves Apache-2.0 commercial-safe models and calculates L40S unit economics", () => {
    const svc = makeSvc();
    const { record } = svc.createConfig(
      "tenant-a",
      "actor-1",
      {
        name: "Prod Model Registry",
        deploymentCombo: "balanced_l40s",
      },
      "idem-f79-1",
    );
    expect(
      svc.createConfig(
        "tenant-a",
        "actor-1",
        { name: "Prod Model Registry" },
        "idem-f79-1",
      ).replayed,
    ).toBe(true);

    const res = svc.auditModel("tenant-a", "actor-1", record.id, {
      modelId: "Qwen3-Coder-30B-A3B-Instruct",
      weightLicense: "Apache-2.0",
      buildsPerMonth: 1000,
    });
    expect(res.verdict).toBe("approved");
    expect(res.quarantined).toBe(false);
    expect(res.estimatedBuildUsd).toBe(0.035);
    expect(res.estimatedMonthlyUsd).toBe(35);
    expect(svc.listAudits("tenant-a", record.id)).toHaveLength(1);
  });

  it("quarantines Qwen3.8-Max, Kimi K3.1 Pro, and Llama 4 multimodal", () => {
    const svc = makeSvc();
    const { record } = svc.createConfig("tenant-a", "actor-1", {
      name: "Strict Registry",
      blockMaasTriggers: true,
      enforceEuCompliance: true,
    });

    const qwenMax = svc.auditModel("tenant-a", "actor-1", record.id, {
      modelId: "Qwen3.8-Max",
      weightLicense: "Custom-MaaS",
      hasMaasClause: true,
    });
    expect(qwenMax.quarantined).toBe(true);
    expect(qwenMax.verdict).toBe("quarantined");

    const kimi = svc.auditModel("tenant-a", "actor-1", record.id, {
      modelId: "Kimi K3.1 Pro",
      weightLicense: "Apache-2.0",
      hasMaasClause: true,
    });
    expect(kimi.quarantined).toBe(true);

    const llama = svc.auditModel("tenant-a", "actor-1", record.id, {
      modelId: "Llama 4 multimodal",
      weightLicense: "Llama-4",
      hasEuRestriction: true,
    });
    expect(llama.quarantined).toBe(true);
  });

  it("enforces tenant isolation, optimistic locking, and soft delete", () => {
    const svc = makeSvc();
    const { record } = svc.createConfig("tenant-a", "actor-1", {
      name: "Tenant A Registry",
    });
    expect(() => svc.getConfig("tenant-b", record.id)).toThrow(
      ModelLicenseAuditNotFoundError,
    );
    expect(() =>
      svc.updateConfig("tenant-a", "actor-1", record.id, {
        name: "Stale",
        expectedVersion: 9,
      }),
    ).toThrow(OptimisticLockError);
    expect(
      svc.updateConfig("tenant-a", "actor-1", record.id, {
        name: "Enterprise Registry",
        deploymentCombo: "enterprise_h100",
        expectedVersion: 1,
      }).version,
    ).toBe(2);
    expect(svc.deleteConfig("tenant-a", "actor-1", record.id)).toBe(true);
    expect(() => svc.getConfig("tenant-a", record.id)).toThrow(
      ModelLicenseAuditNotFoundError,
    );
  });
});
