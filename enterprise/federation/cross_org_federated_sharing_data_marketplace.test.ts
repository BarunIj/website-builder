import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  OptimisticLockError,
  createProdSqliteDb,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  computeGrantSha256,
  negotiateCapabilityIntersection,
  signFederationGrantToken,
  verifyFederationGrantToken,
} from "./cross_org_federated_sharing_data_marketplace_adapter";
import {
  F37_CLOUD_EVENT_TYPE,
  F37_CONTRACT,
  F37_FEATURE_ID,
} from "./cross_org_federated_sharing_data_marketplace_schema";
import { CrossOrgFederationService } from "./cross_org_federated_sharing_data_marketplace_service";

describe("R36-F37 CrossOrgFederationService", () => {
  let db: ProdDb;
  let service: CrossOrgFederationService;
  const signingSecret = "unit-test-f37-signing-secret";

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new CrossOrgFederationService({
      db,
      signingSecret,
    });
  });

  afterEach(() => {
    db.$client.close();
  });

  it("supports link CRUD lifecycle and idempotency deduplication", () => {
    const first = service.createLink(
      "tenant-alpha",
      "actor-admin",
      "idem-f37-1",
      {
        peerOrgId: "org-partner-1",
        peerEndpoint: "https://partner1.example/federation",
        sharedCapabilities: ["dataset:read", "schema:sync"],
      },
    );

    expect(first.deduplicated).toBe(false);
    expect(first.event.type).toBe(F37_CLOUD_EVENT_TYPE);
    expect(first.event.data.featureId).toBe(F37_FEATURE_ID);
    expect(first.event.data.contract).toBe(F37_CONTRACT);
    expect(first.event.data.dataResidency).toBe("global");

    const duplicate = service.createLink(
      "tenant-alpha",
      "actor-admin",
      "idem-f37-1",
      {
        peerOrgId: "org-partner-1",
        peerEndpoint: "https://partner1.example/federation",
        sharedCapabilities: ["dataset:read"],
      },
    );

    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.row.id).toBe(first.row.id);

    const fetched = service.getLink("tenant-alpha", first.row.id);
    expect(fetched?.id).toBe(first.row.id);
    expect(service.listLinks("tenant-alpha")).toHaveLength(1);

    const updated = service.updateLink(
      "tenant-alpha",
      "actor-admin",
      first.row.id,
      {
        expectedVersion: 1,
        status: "paused",
      },
    );
    expect(updated?.version).toBe(2);
    expect(updated?.status).toBe("paused");

    const deleted = service.softDeleteLink(
      "tenant-alpha",
      "actor-admin",
      first.row.id,
    );
    expect(deleted).toEqual({ deleted: true });
    expect(service.getLink("tenant-alpha", first.row.id)).toBeNull();
  });

  it("throws OptimisticLockError on version mismatch", () => {
    const { row } = service.createLink(
      "tenant-lock",
      "actor-1",
      "idem-lock-f37",
      {
        peerOrgId: "org-lock",
        peerEndpoint: "https://lock.example/fed",
        sharedCapabilities: ["dataset:read"],
      },
    );

    service.updateLink("tenant-lock", "actor-1", row.id, {
      expectedVersion: 1,
      status: "paused",
    });

    let caught: unknown;
    try {
      service.updateLink("tenant-lock", "actor-1", row.id, {
        expectedVersion: 1,
        status: "revoked",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(OptimisticLockError);
    if (caught instanceof OptimisticLockError) {
      expect(caught.code).toBe("VERSION_CONFLICT");
      expect(caught.expectedVersion).toBe(1);
      expect(caught.actualVersion).toBe(2);
    }
  });

  it("negotiates deterministic capability intersection within < 50ms SLA and persists grants", () => {
    const { row } = service.createLink(
      "tenant-fed",
      "actor-fed",
      "idem-fed-neg",
      {
        peerOrgId: "org-mesh",
        peerEndpoint: "https://mesh.example/federation",
        sharedCapabilities: ["dataset:read", "component:pull", "schema:sync"],
        dataResidency: "eu-central-1",
      },
    );

    const adapterCheck = negotiateCapabilityIntersection(
      ["dataset:read", "component:pull", "schema:sync"],
      ["telemetry:share", "schema:sync", "dataset:read", "schema:sync"],
    );
    expect(adapterCheck.grantedCapabilities).toEqual([
      "dataset:read",
      "schema:sync",
    ]);
    expect(adapterCheck.rejectedCapabilities).toEqual(["telemetry:share"]);
    expect(adapterCheck.negotiationMs).toBeLessThan(50);
    expect(adapterCheck.withinSla).toBe(true);

    const result = service.negotiateCapabilities("tenant-fed", "actor-fed", {
      linkId: row.id,
      requestedCapabilities: [
        "telemetry:share",
        "schema:sync",
        "dataset:read",
        "schema:sync",
      ],
      ttlSeconds: 1800,
    });

    expect(result.linkId).toBe(row.id);
    expect(result.grantedCapabilities).toEqual(["dataset:read", "schema:sync"]);
    expect(result.negotiationMs).toBeLessThan(50);
    expect(result.withinSla).toBe(true);
    expect(result.grants).toHaveLength(2);
    for (const grant of result.grants) {
      expect(grant.grantSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(grant.peerOrgId).toBe("org-mesh");
    }

    const storedGrants = service.listGrants("tenant-fed", row.id);
    expect(storedGrants).toHaveLength(2);
    expect(storedGrants.map((g) => g.capability).sort()).toEqual([
      "dataset:read",
      "schema:sync",
    ]);

    const verified = service.verifyGrantToken(result.token);
    expect(verified.valid).toBe(true);
    expect(verified.payload?.grantedCapabilities).toEqual([
      "dataset:read",
      "schema:sync",
    ]);
  });

  it("verifies HMAC-SHA256 grant tokens and rejects tampering, wrong secrets, and expiry", () => {
    const now = 1_700_000_000_000;
    const payload = {
      tenantId: "tenant-hmac",
      linkId: "link-123",
      peerOrgId: "org-peer",
      actorId: "actor-1",
      grantedCapabilities: ["dataset:read" as const],
      issuedAt: now,
      expiresAt: now + 60_000,
      grantSha256: computeGrantSha256({ linkId: "link-123" }),
    };

    const token = signFederationGrantToken(payload, signingSecret);
    expect(verifyFederationGrantToken(token, signingSecret, now).valid).toBe(
      true,
    );

    // Tampered payload
    const [, sig] = token.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({ ...payload, grantedCapabilities: ["telemetry:share"] }),
      "utf8",
    ).toString("base64url");
    expect(
      verifyFederationGrantToken(`${forgedPayload}.${sig}`, signingSecret, now),
    ).toEqual({ valid: false, reason: "INVALID_SIGNATURE" });

    // Tampered signature
    const badSig = sig!.slice(0, -1) + (sig!.endsWith("0") ? "1" : "0");
    expect(
      verifyFederationGrantToken(
        `${token.split(".")[0]}.${badSig}`,
        signingSecret,
        now,
      ),
    ).toEqual({ valid: false, reason: "INVALID_SIGNATURE" });

    // Wrong secret
    expect(verifyFederationGrantToken(token, "wrong-secret", now)).toEqual({
      valid: false,
      reason: "INVALID_SIGNATURE",
    });

    // Expired token
    expect(
      verifyFederationGrantToken(token, signingSecret, now + 60_001),
    ).toEqual({ valid: false, reason: "TOKEN_EXPIRED" });

    // Malformed token
    expect(
      verifyFederationGrantToken("not-a-valid-token", signingSecret, now),
    ).toEqual({ valid: false, reason: "MALFORMED_TOKEN" });
  });

  it("enforces cross-tenant isolation across links, negotiations, and grants", () => {
    const { row } = service.createLink(
      "tenant-one",
      "actor-one",
      "idem-iso-f37",
      {
        peerOrgId: "org-one",
        peerEndpoint: "https://one.example/fed",
        sharedCapabilities: ["dataset:read", "component:pull"],
      },
    );

    service.negotiateCapabilities("tenant-one", "actor-one", {
      linkId: row.id,
      requestedCapabilities: ["dataset:read"],
    });

    expect(service.getLink("tenant-two", row.id)).toBeNull();
    expect(service.listLinks("tenant-two")).toHaveLength(0);
    expect(
      service.updateLink("tenant-two", "actor-two", row.id, {
        expectedVersion: 1,
        status: "revoked",
      }),
    ).toBeNull();
    expect(service.softDeleteLink("tenant-two", "actor-two", row.id)).toEqual({
      deleted: false,
    });
    expect(service.listGrants("tenant-two", row.id)).toHaveLength(0);
    expect(() =>
      service.negotiateCapabilities("tenant-two", "actor-two", {
        linkId: row.id,
        requestedCapabilities: ["dataset:read"],
      }),
    ).toThrow();
  });

  it("opens tenant circuit breaker after repeated failures without affecting other tenants", () => {
    const breaker = new TenantCircuitBreaker(5, 30_000, 30_000);
    const cbService = new CrossOrgFederationService({
      db,
      signingSecret,
      circuitBreaker: breaker,
    });

    for (let i = 0; i < 5; i += 1) {
      expect(() =>
        cbService.negotiateCapabilities("tenant-failing", "actor-x", {
          linkId: "missing-link",
          requestedCapabilities: ["dataset:read"],
        }),
      ).toThrow();
    }

    expect(breaker.isOpen("tenant-failing")).toBe(true);
    expect(() =>
      cbService.createLink("tenant-failing", "actor-x", "idem-after-open", {
        peerOrgId: "org-x",
        peerEndpoint: "https://x.example/fed",
        sharedCapabilities: ["dataset:read"],
      }),
    ).toThrow(/Circuit breaker open/);

    const healthy = cbService.createLink(
      "tenant-healthy",
      "actor-y",
      "idem-healthy",
      {
        peerOrgId: "org-y",
        peerEndpoint: "https://y.example/fed",
        sharedCapabilities: ["dataset:read"],
      },
    );
    expect(healthy.deduplicated).toBe(false);
  });
});
