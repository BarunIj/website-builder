import { beforeEach, describe, expect, it } from "vitest";
import {
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  type ProdDb,
  createProdSqliteDb,
} from "../../src/server/prod/db_repositories";
import { FEATURE_ID_F69 } from "./custom_domain_contracts";
import {
  CustomDomainError,
  CustomDomainService,
} from "./custom_domain_service";

describe("R36-F69 Automated Custom Domain, SSL & Edge-Cache Wiring", () => {
  let db: ProdDb;
  let now: number;
  let service: CustomDomainService;
  let ledger: DrizzleUsageLedgerRepository;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    now = 1_760_000_000_000;
    service = new CustomDomainService(db, () => now);
    ledger = new DrizzleUsageLedgerRepository(db);
  });

  it("supports CRUD lifecycle, idempotency replay, optimistic locking, and soft delete", () => {
    const first = service.createDomain("tenant_a", "actor_1", {
      idempotencyKey: "idem-dom-1",
      name: "Primary Marketing Domain",
      hostname: "www.acme-sites.com",
      registrar: "cloudflare",
    });
    expect(first.replayed).toBe(false);
    expect(first.record.status).toBe("pending_dns");
    expect(first.record.payload.hostname).toBe("www.acme-sites.com");
    expect(first.record.payload.dnsRecords).toHaveLength(2);

    const replay = service.createDomain("tenant_a", "actor_1", {
      idempotencyKey: "idem-dom-1",
      name: "Primary Marketing Domain",
      hostname: "www.acme-sites.com",
    });
    expect(replay.replayed).toBe(true);
    expect(replay.record.id).toBe(first.record.id);

    const fetched = service.getDomain("tenant_a", first.record.id);
    expect(fetched?.id).toBe(first.record.id);
    expect(service.listDomains("tenant_a")).toHaveLength(1);

    now += 1000;
    const updated = service.updateDomain(
      "tenant_a",
      "actor_1",
      first.record.id,
      {
        expectedVersion: 1,
        name: "Updated Marketing Domain",
        edgeCacheEnabled: false,
      },
    );
    expect(updated.version).toBe(2);
    expect(updated.payload.name).toBe("Updated Marketing Domain");
    expect(updated.payload.edgeCacheEnabled).toBe(false);

    expect(() =>
      service.updateDomain("tenant_a", "actor_1", first.record.id, {
        expectedVersion: 1,
        name: "Stale Write",
      }),
    ).toThrow(OptimisticLockError);

    expect(service.deleteDomain("tenant_a", "actor_1", first.record.id)).toBe(
      true,
    );
    expect(service.getDomain("tenant_a", first.record.id)).toBeNull();
    expect(service.listDomains("tenant_a")).toHaveLength(0);
    expect(service.deleteDomain("tenant_a", "actor_1", first.record.id)).toBe(
      false,
    );
  });

  it("enforces strict cross-tenant isolation across reads, updates, deletes, and verifications", () => {
    const created = service.createDomain("tenant_a", "actor_a", {
      idempotencyKey: "idem-iso-1",
      name: "Tenant A Domain",
      hostname: "app.tenant-a.dev",
    });

    expect(service.getDomain("tenant_b", created.record.id)).toBeNull();
    expect(service.listDomains("tenant_b")).toHaveLength(0);
    expect(service.deleteDomain("tenant_b", "actor_b", created.record.id)).toBe(
      false,
    );
    expect(() =>
      service.updateDomain("tenant_b", "actor_b", created.record.id, {
        expectedVersion: 1,
        name: "Hijack",
      }),
    ).toThrow(CustomDomainError);
    expect(() =>
      service.verifyDomain("tenant_b", "actor_b", created.record.id, {
        dnsRecordPresent: true,
      }),
    ).toThrow(CustomDomainError);

    service.verifyDomain("tenant_a", "actor_a", created.record.id, {
      dnsRecordPresent: true,
    });
    expect(
      service.listVerifications("tenant_a", created.record.id),
    ).toHaveLength(1);
    expect(
      service.listVerifications("tenant_b", created.record.id),
    ).toHaveLength(0);
  });

  it("rejects invalid hostnames with protocols, slashes, or malformed labels", () => {
    const invalidHostnames = [
      "https://example.com",
      "http://example.com",
      "example.com/path",
      "example.com/",
      "not_a_domain.com",
      "-leading.example.com",
      "localhost",
      "*.wildcard.example.com",
    ];

    for (const [idx, hostname] of invalidHostnames.entries()) {
      expect(() =>
        service.createDomain("tenant_a", "actor_1", {
          idempotencyKey: `idem-bad-${idx}`,
          name: `Bad ${idx}`,
          hostname,
        }),
      ).toThrow();
    }
  });

  it("returns guided DNS fallback steps when dnsRecordPresent is false", () => {
    const created = service.createDomain("tenant_a", "actor_1", {
      idempotencyKey: "idem-guided-1",
      name: "GoDaddy Custom Domain",
      hostname: "shop.brand.io",
      registrar: "godaddy",
    });

    const result = service.verifyDomain(
      "tenant_a",
      "actor_1",
      created.record.id,
      {
        dnsRecordPresent: false,
        registrar: "godaddy",
      },
    );

    expect(result.dnsVerified).toBe(false);
    expect(result.tlsVersion).toBe("TLS_PENDING");
    expect(result.edgeCacheEnabled).toBe(false);
    expect(result.domain.status).toBe("pending_dns");
    expect(result.guidedSteps.length).toBeGreaterThanOrEqual(4);
    expect(result.guidedSteps.join(" ")).toContain("GoDaddy");
    expect(result.dnsRecords.map((r) => r.type)).toEqual(["CNAME", "TXT"]);
    expect(result.verifySha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("activates Auto TLS 1.3 and edge-cache headers when DNS record is verified", () => {
    const created = service.createDomain("tenant_a", "actor_1", {
      idempotencyKey: "idem-tls-1",
      name: "Verified Domain",
      hostname: "portal.enterprise.org",
      registrar: "cloudflare",
    });

    const result = service.verifyDomain(
      "tenant_a",
      "actor_1",
      created.record.id,
      {
        dnsRecordPresent: true,
        edgeCacheEnabled: true,
        cacheControlHeader: "public, max-age=60, s-maxage=3600",
      },
    );

    expect(result.dnsVerified).toBe(true);
    expect(result.tlsVersion).toBe("TLSv1.3");
    expect(result.edgeCacheEnabled).toBe(true);
    expect(result.domain.status).toBe("ssl_active");
    expect(result.guidedSteps).toHaveLength(0);
    expect(result.edgeCacheHeaders.xEdgeCacheWiring).toBe("enabled");
    expect(result.edgeCacheHeaders.cacheControl).toBe(
      "public, max-age=60, s-maxage=3600",
    );
    expect(result.edgeCacheHeaders.strictTransportSecurity).toContain(
      "max-age=",
    );

    const history = service.listVerifications("tenant_a", created.record.id);
    expect(history).toHaveLength(1);
    expect(history[0]?.dnsVerified).toBe(1);
    expect(history[0]?.tlsVersion).toBe("TLSv1.3");
    expect(history[0]?.edgeCacheEnabled).toBe(1);
    expect(history[0]?.verifySha256).toBe(result.verifySha256);

    const ledgerEntries = ledger.listByTenant("tenant_a", FEATURE_ID_F69);
    expect(ledgerEntries.some((e) => e.operation === "create_domain")).toBe(
      true,
    );
    expect(
      ledgerEntries.some(
        (e) => e.operation === "verify_domain" && e.statusCode === 200,
      ),
    ).toBe(true);
  });

  it("opens the per-tenant circuit breaker after 5 consecutive provider failures and recovers after cooldown", () => {
    const created = service.createDomain("tenant_cb", "actor_1", {
      idempotencyKey: "idem-cb-1",
      name: "Flaky DNS Domain",
      hostname: "flaky.example.net",
    });

    for (let i = 0; i < 5; i += 1) {
      expect(() =>
        service.verifyDomain("tenant_cb", "actor_1", created.record.id, {
          dnsRecordPresent: false,
          simulatedError: true,
        }),
      ).toThrowError(/DNS verification provider failed/);
    }

    try {
      service.verifyDomain("tenant_cb", "actor_1", created.record.id, {
        dnsRecordPresent: true,
      });
      throw new Error("Expected CIRCUIT_OPEN error");
    } catch (err) {
      expect(err).toBeInstanceOf(CustomDomainError);
      expect((err as CustomDomainError).code).toBe("CIRCUIT_OPEN");
      expect((err as CustomDomainError).statusCode).toBe(503);
    }

    now += 31_000;
    const recovered = service.verifyDomain(
      "tenant_cb",
      "actor_1",
      created.record.id,
      {
        dnsRecordPresent: true,
      },
    );
    expect(recovered.dnsVerified).toBe(true);
    expect(recovered.tlsVersion).toBe("TLSv1.3");
  });
});
