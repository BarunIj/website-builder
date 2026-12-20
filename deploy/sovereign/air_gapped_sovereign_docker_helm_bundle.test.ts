import { beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { verifyBundleSignature } from "./air_gapped_sovereign_docker_helm_bundle_adapter";
import { SovereignBundleService } from "./air_gapped_sovereign_docker_helm_bundle_service";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const SECRET = "test-sovereign-signing-secret-32chars";

describe("R36-F31 Air-Gapped Sovereign Docker/Helm Bundle", () => {
  let db: ProdDb;
  let service: SovereignBundleService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new SovereignBundleService(db, { signingSecret: SECRET });
  });

  it("creates, deduplicates, signs, and verifies a pinned air-gapped Helm bundle", () => {
    const input = {
      releaseName: "atelier-prod",
      chartVersion: "1.2.0",
      registryMirror: "registry.gov.local:5000",
      airGapped: true,
      replicas: 3,
      images: [
        { name: "website-builder/api", tag: "1.2.0", digestSha256: DIGEST_A },
        { name: "website-builder/web", tag: "1.2.0", digestSha256: DIGEST_B },
      ],
    };

    const first = service.createBundle(
      "tenant_alpha",
      "actor_1",
      "idem-f31-1",
      input,
    );
    expect(first.deduplicated).toBe(false);
    expect(first.artifact.airGapPolicy.egressBlocked).toBe(true);
    expect(first.artifact.airGapPolicy.allDigestsPinned).toBe(true);
    expect(first.artifact.withinSla).toBe(true);
    expect(first.artifact.valuesYaml).toContain(
      `registry.gov.local:5000/website-builder/api@${DIGEST_A}`,
    );
    expect(
      verifyBundleSignature(
        first.artifact.bundleSha256,
        first.artifact.signatureHmacSha256,
        SECRET,
      ),
    ).toBe(true);
    expect(
      verifyBundleSignature(
        first.artifact.bundleSha256,
        "0".repeat(64),
        SECRET,
      ),
    ).toBe(false);

    const dup = service.createBundle(
      "tenant_alpha",
      "actor_1",
      "idem-f31-1",
      input,
    );
    expect(dup.deduplicated).toBe(true);
    expect(dup.row.id).toBe(first.row.id);
  });

  it("enforces optimistic locking and cross-tenant isolation", () => {
    const created = service.createBundle(
      "tenant_alpha",
      "actor_1",
      "idem-f31-lock",
      {
        releaseName: "alpha-rel",
        images: [{ name: "api", tag: "1.0.0", digestSha256: DIGEST_A }],
      },
    );

    expect(service.getBundle("tenant_beta", created.row.id)).toBeNull();
    expect(service.listBundles("tenant_beta")).toHaveLength(0);

    const updated = service.updateBundle(
      "tenant_alpha",
      "actor_1",
      created.row.id,
      { expectedVersion: 1, replicas: 5, status: "deployed" },
    );
    expect(updated?.version).toBe(2);
    expect(updated?.status).toBe("deployed");

    expect(() =>
      service.updateBundle("tenant_alpha", "actor_1", created.row.id, {
        expectedVersion: 1,
        replicas: 6,
      }),
    ).toThrow(OptimisticLockError);
  });

  it("reconciles GitOps namespace and reports cold-boot SLA status", () => {
    const created = service.createBundle(
      "tenant_alpha",
      "actor_1",
      "idem-f31-rec",
      {
        releaseName: "sovereign-core",
        images: [{ name: "api", tag: "1.0.0", digestSha256: DIGEST_A }],
      },
    );

    const ok = service.reconcileBundle("tenant_alpha", "actor_1", {
      bundleId: created.row.id,
      targetNamespace: "sovereign-prod",
      observedColdBootMs: 42_000,
    });
    expect(ok?.reconciled).toBe(true);
    expect(ok?.artifact.withinSla).toBe(true);

    const slow = service.reconcileBundle("tenant_alpha", "actor_1", {
      bundleId: created.row.id,
      targetNamespace: "sovereign-prod",
      observedColdBootMs: 120_000,
    });
    expect(slow?.artifact.withinSla).toBe(false);
  });
});
