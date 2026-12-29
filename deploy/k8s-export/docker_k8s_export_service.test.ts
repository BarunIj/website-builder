import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "vitest";
import {
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  createProdSqliteDb,
} from "../../src/server/prod/db_repositories";
import {
  DOCKER_K8S_EXPORT_FEATURE_ID,
  DockerK8sExportServiceError,
  PINNED_NODE_ALPINE_IMAGE,
  PINNED_NODE_DEBIAN_IMAGE,
} from "./docker_k8s_export_contracts";
import { DockerK8sExportService } from "./docker_k8s_export_service";

function setupService(initialNow = 1_760_000_000_000) {
  let clock = initialNow;
  const db = createProdSqliteDb(":memory:");
  const service = new DockerK8sExportService(db, {
    nowMs: () => clock,
  });
  const ledgerRepo = new DrizzleUsageLedgerRepository(db);
  return {
    db,
    service,
    ledgerRepo,
    advanceTime: (deltaMs: number) => {
      clock += deltaMs;
    },
  };
}

describe("R36-F70 DockerK8sExportService", () => {
  it("supports CRUD, idempotency, optimistic locking, and soft delete", () => {
    const { service } = setupService();

    const created = service.createExport("tenant-a", "actor-1", {
      idempotencyKey: "exp-key-1",
      name: "Marketing Site Export",
      appName: "marketing-site",
      dependencies: ["express@4.21.2", "zod@3.24.2"],
    });
    assert.equal(created.replayed, false);
    assert.equal(created.record.version, 1);
    assert.equal(created.record.status, "draft");
    assert.equal(created.record.payload.vendorPhoneHome, false);

    // Idempotent replay
    const replayed = service.createExport("tenant-a", "actor-1", {
      idempotencyKey: "exp-key-1",
      name: "Marketing Site Export",
      appName: "marketing-site",
    });
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.record.id, created.record.id);

    // Read & list
    const fetched = service.getExport("tenant-a", created.record.id);
    assert.ok(fetched);
    assert.equal(fetched.id, created.record.id);
    assert.equal(service.listExports("tenant-a").length, 1);

    // Optimistic lock update
    const updated = service.updateExport(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        expectedVersion: 1,
        replicas: 4,
        status: "ready",
      },
    );
    assert.equal(updated.version, 2);
    assert.equal(updated.status, "ready");
    assert.equal(updated.payload.replicas, 4);

    assert.throws(
      () =>
        service.updateExport("tenant-a", "actor-1", created.record.id, {
          expectedVersion: 1,
          replicas: 6,
        }),
      (err: unknown) => err instanceof OptimisticLockError,
    );

    // Soft delete
    assert.equal(
      service.deleteExport("tenant-a", "actor-1", created.record.id),
      true,
    );
    assert.equal(
      service.deleteExport("tenant-a", "actor-1", created.record.id),
      false,
    );
    assert.equal(service.getExport("tenant-a", created.record.id), null);
    assert.equal(service.listExports("tenant-a").length, 0);
  });

  it("enforces strict cross-tenant isolation", () => {
    const { service } = setupService();

    const created = service.createExport("tenant-a", "actor-a", {
      idempotencyKey: "iso-1",
      name: "Tenant A App",
      appName: "tenant-a-app",
    });
    const bundle = service.generateBundle(
      "tenant-a",
      "actor-a",
      created.record.id,
    );
    assert.ok(bundle.bundleSha256);

    assert.equal(service.getExport("tenant-b", created.record.id), null);
    assert.equal(service.listExports("tenant-b").length, 0);
    assert.equal(service.listBundles("tenant-b", created.record.id).length, 0);
    assert.equal(
      service.deleteExport("tenant-b", "actor-b", created.record.id),
      false,
    );
    assert.throws(
      () =>
        service.updateExport("tenant-b", "actor-b", created.record.id, {
          expectedVersion: 1,
          name: "Hijack",
        }),
      (err: unknown) =>
        err instanceof DockerK8sExportServiceError && err.code === "NOT_FOUND",
    );
    assert.throws(
      () => service.generateBundle("tenant-b", "actor-b", created.record.id),
      (err: unknown) =>
        err instanceof DockerK8sExportServiceError && err.code === "NOT_FOUND",
    );
  });

  it("pins Alpine for pure JS deps and Debian for native deps", () => {
    const { service } = setupService();

    const pure = service.createExport("tenant-a", "actor-1", {
      idempotencyKey: "alpine-1",
      name: "Pure JS",
      appName: "pure-js-app",
      dependencies: ["hono@4.7.0", "zod@3.24.2"],
    });
    const alpineBundle = service.generateBundle(
      "tenant-a",
      "actor-1",
      pure.record.id,
    );
    assert.equal(alpineBundle.baseImageFamily, "alpine");
    assert.equal(alpineBundle.baseImage, PINNED_NODE_ALPINE_IMAGE);
    assert.ok(
      alpineBundle.dockerfile.includes(`FROM ${PINNED_NODE_ALPINE_IMAGE}`),
    );
    assert.ok(alpineBundle.dockerfile.includes("apk add --no-cache"));

    const native = service.createExport("tenant-a", "actor-1", {
      idempotencyKey: "debian-1",
      name: "Native Deps",
      appName: "native-app",
      dependencies: ["better-sqlite3@11.8.1", "sharp@0.33.5"],
    });
    const debianBundle = service.generateBundle(
      "tenant-a",
      "actor-1",
      native.record.id,
    );
    assert.equal(debianBundle.baseImageFamily, "debian");
    assert.equal(debianBundle.baseImage, PINNED_NODE_DEBIAN_IMAGE);
    assert.deepEqual(debianBundle.nativeDependencies, [
      "better-sqlite3@11.8.1",
      "sharp@0.33.5",
    ]);
    assert.ok(
      debianBundle.dockerfile.includes(`FROM ${PINNED_NODE_DEBIAN_IMAGE}`),
    );
    assert.ok(debianBundle.dockerfile.includes("apt-get update"));
  });

  it("generates Helm Chart.yaml/values.yaml, CycloneDX SBOM, real sha256, and guarantees zero vendor phone-home", () => {
    const { service, ledgerRepo } = setupService();

    const created = service.createExport("tenant-a", "actor-1", {
      idempotencyKey: "bundle-1",
      name: "Full Bundle",
      appName: "full-bundle",
      imageRepository: "registry.internal/full-bundle",
      imageTag: "2.3.4",
      port: 8080,
      replicas: 3,
      dependencies: ["fastify@5.2.1", "zod@3.24.2"],
    });

    // Reject vendor phone-home attempt
    assert.throws(
      () =>
        service.generateBundle("tenant-a", "actor-1", created.record.id, {
          vendorPhoneHome: true,
        }),
      (err: unknown) =>
        err instanceof DockerK8sExportServiceError &&
        err.code === "VENDOR_PHONE_HOME_FORBIDDEN",
    );

    const bundle = service.generateBundle(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        chartVersion: "1.2.0",
      },
    );

    assert.equal(bundle.vendorPhoneHome, false);
    assert.equal(bundle.helmIncluded, true);
    assert.equal(bundle.sbomIncluded, true);
    assert.ok(bundle.helm);
    assert.ok(bundle.helm.chartYaml.includes("apiVersion: v2"));
    assert.ok(bundle.helm.chartYaml.includes("version: 1.2.0"));
    assert.ok(bundle.helm.valuesYaml.includes("vendorPhoneHome: false"));
    assert.ok(bundle.helm.valuesYaml.includes('VENDOR_PHONE_HOME: "false"'));
    assert.ok(bundle.dockerfile.includes("ENV VENDOR_PHONE_HOME=false"));
    assert.ok(bundle.dockerfile.includes("USER app"));

    assert.ok(bundle.sbom);
    assert.equal(bundle.sbom.bomFormat, "CycloneDX");
    assert.equal(bundle.sbom.specVersion, "1.5");
    assert.equal(
      bundle.sbom.metadata.properties.find((p) => p.name === "vendorPhoneHome")
        ?.value,
      "false",
    );
    assert.ok(bundle.sbom.components.length >= 3);

    const expectedSha = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          exportId: created.record.id,
          baseImage: bundle.baseImage,
          dockerfile: bundle.dockerfile,
          helm: bundle.helm,
          sbom: bundle.sbom,
          vendorPhoneHome: false,
        }),
        "utf8",
      )
      .digest("hex");
    assert.equal(bundle.bundleSha256, expectedSha);

    const persistedBundles = service.listBundles("tenant-a", created.record.id);
    assert.equal(persistedBundles.length, 1);
    assert.equal(persistedBundles[0].vendorPhoneHome, 0);
    assert.equal(persistedBundles[0].helmIncluded, 1);
    assert.equal(persistedBundles[0].sbomIncluded, 1);
    assert.equal(persistedBundles[0].bundleSha256, expectedSha);

    const ledgerEntries = ledgerRepo.listByTenant(
      "tenant-a",
      DOCKER_K8S_EXPORT_FEATURE_ID,
    );
    assert.ok(ledgerEntries.length >= 3);
    assert.ok(
      ledgerEntries.some((entry) => entry.operation === "generate_bundle"),
    );
  });

  it("opens tenant circuit breaker after 5 failures and recovers after cooldown", () => {
    const { service, advanceTime } = setupService();

    for (let i = 0; i < 5; i += 1) {
      assert.throws(
        () => service.generateBundle("tenant-cb", "actor-cb", "missing-id"),
        (err: unknown) =>
          err instanceof DockerK8sExportServiceError &&
          err.code === "NOT_FOUND",
      );
    }

    assert.throws(
      () => service.generateBundle("tenant-cb", "actor-cb", "missing-id"),
      (err: unknown) =>
        err instanceof DockerK8sExportServiceError &&
        err.code === "CIRCUIT_OPEN",
    );

    // Other tenant unaffected
    const other = service.createExport("tenant-healthy", "actor-h", {
      idempotencyKey: "healthy-1",
      name: "Healthy",
      appName: "healthy-app",
    });
    assert.equal(other.replayed, false);

    // Cooldown elapses (30s)
    advanceTime(30_001);
    const recovered = service.createExport("tenant-cb", "actor-cb", {
      idempotencyKey: "cb-recovered-1",
      name: "Recovered",
      appName: "recovered-app",
    });
    assert.equal(recovered.replayed, false);
  });
});
