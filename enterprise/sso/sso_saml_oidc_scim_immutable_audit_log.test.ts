import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  OptimisticLockError,
  createProdSqliteDb,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  mapScimGroupsToRebacTuples,
  signSsoAssertion,
  verifySsoAssertion,
} from "./sso_saml_oidc_scim_immutable_audit_log_adapter";
import { CLOUD_EVENT_TYPE } from "./sso_saml_oidc_scim_immutable_audit_log_schema";
import { EnterpriseSsoScimAuditService } from "./sso_saml_oidc_scim_immutable_audit_log_service";

describe("R36-F27 EnterpriseSsoScimAuditService", () => {
  let db: ProdDb;
  let service: EnterpriseSsoScimAuditService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new EnterpriseSsoScimAuditService({
      db,
      assertionSecret: "unit-test-secret-key",
    });
  });

  afterEach(() => {
    db.$client.close();
  });

  it("supports provider CRUD lifecycle and idempotency deduplication", () => {
    const first = service.createProvider({
      tenantId: "tenant-alpha",
      idempotencyKey: "idem-sso-1",
      input: {
        providerType: "oidc",
        issuerUrl: "https://idp.alpha.example/oauth2/default",
        audience: "atelier-alpha",
        scimEnabled: true,
        groupRoleMap: {
          "eng-admins": "admin",
          "eng-editors": "editor",
        },
        enforceJitProvisioning: true,
      },
    });

    expect(first.deduplicated).toBe(false);
    expect(first.event.type).toBe(CLOUD_EVENT_TYPE);

    const duplicate = service.createProvider({
      tenantId: "tenant-alpha",
      idempotencyKey: "idem-sso-1",
      input: {
        providerType: "oidc",
        issuerUrl: "https://idp.alpha.example/oauth2/default",
        audience: "atelier-alpha",
        groupRoleMap: { "eng-admins": "admin" },
      },
    });

    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.row.id).toBe(first.row.id);

    const loaded = service.getProvider("tenant-alpha", first.row.id);
    expect(loaded?.id).toBe(first.row.id);
    expect(service.listProviders("tenant-alpha")).toHaveLength(1);

    const updated = service.updateProvider({
      tenantId: "tenant-alpha",
      id: first.row.id,
      input: {
        expectedVersion: 1,
        status: "paused",
        scimEnabled: false,
      },
    });
    expect(updated?.version).toBe(2);
    expect(updated?.status).toBe("paused");

    const deleted = service.softDeleteProvider({
      tenantId: "tenant-alpha",
      id: first.row.id,
    });
    expect(deleted).toEqual({ deleted: true });
    expect(service.getProvider("tenant-alpha", first.row.id)).toBeNull();
  });

  it("maps SCIM groups to ReBAC tuples atomically in under 50ms with deterministic digest", () => {
    const { row } = service.createProvider({
      tenantId: "tenant-beta",
      idempotencyKey: "idem-beta-1",
      input: {
        providerType: "saml",
        issuerUrl: "https://sso.beta.example/saml",
        audience: "urn:atelier:beta",
        groupRoleMap: {
          owners: "owner",
          admins: "admin",
          viewers: "viewer",
        },
      },
    });

    const provision = service.syncScimEvent({
      tenantId: "tenant-beta",
      providerId: row.id,
      input: {
        operation: "user.provision",
        externalUserId: "ext-u-42",
        email: "alice@beta.example",
        groups: ["viewers", "admins", "unmapped-group", "admins"],
        active: true,
      },
    });

    expect(provision.durationMs).toBeLessThan(50);
    expect(provision.mapping.tuples).toEqual([
      {
        object: "tenant:tenant-beta",
        relation: "admin",
        subject: "user:ext-u-42",
        action: "write",
      },
      {
        object: "tenant:tenant-beta",
        relation: "viewer",
        subject: "user:ext-u-42",
        action: "write",
      },
    ]);

    const deterministicCheck = mapScimGroupsToRebacTuples(
      "tenant-beta",
      "ext-u-42",
      ["admins", "viewers"],
      { admins: "admin", viewers: "viewer" },
      true,
    );
    expect(provision.mapping.syncDigest).toBe(deterministicCheck.syncDigest);

    const deprovision = service.syncScimEvent({
      tenantId: "tenant-beta",
      providerId: row.id,
      input: {
        operation: "user.deprovision",
        externalUserId: "ext-u-42",
        email: "alice@beta.example",
        groups: ["admins", "viewers"],
        active: true,
      },
    });

    expect(deprovision.mapping.tuples.every((t) => t.action === "delete")).toBe(
      true,
    );
  });

  it("verifies immutable SHA-256 audit hash-chain and detects DB row tampering", () => {
    const { row } = service.createProvider({
      tenantId: "tenant-audit",
      idempotencyKey: "idem-audit-1",
      input: {
        providerType: "oidc",
        issuerUrl: "https://idp.audit.example",
        audience: "atelier-audit",
        groupRoleMap: { staff: "editor" },
      },
    });

    service.syncScimEvent({
      tenantId: "tenant-audit",
      providerId: row.id,
      input: {
        operation: "user.provision",
        externalUserId: "u-1",
        email: "u1@audit.example",
        groups: ["staff"],
      },
    });
    service.syncScimEvent({
      tenantId: "tenant-audit",
      providerId: row.id,
      input: {
        operation: "group.sync",
        externalUserId: "u-1",
        email: "u1@audit.example",
        groups: ["staff"],
      },
    });
    service.syncScimEvent({
      tenantId: "tenant-audit",
      providerId: row.id,
      input: {
        operation: "user.deprovision",
        externalUserId: "u-1",
        email: "u1@audit.example",
        groups: ["staff"],
      },
    });

    const validResult = service.verifyAuditChain("tenant-audit");
    expect(validResult).toEqual({ valid: true, checkedCount: 3 });

    // Tamper directly with row 2 in SQLite to simulate unauthorized mutation.
    db.$client
      .prepare(
        "UPDATE website_builder_f27_audit_chain SET payload_json = ? WHERE tenant_id = ? AND seq_num = 2",
      )
      .run(JSON.stringify({ tampered: true }), "tenant-audit");

    const tamperedResult = service.verifyAuditChain("tenant-audit");
    expect(tamperedResult.valid).toBe(false);
    expect(tamperedResult.brokenAtSeq).toBe(2);
  });

  it("throws OptimisticLockError on version mismatch", () => {
    const { row } = service.createProvider({
      tenantId: "tenant-lock",
      idempotencyKey: "idem-lock-1",
      input: {
        providerType: "oidc",
        issuerUrl: "https://idp.lock.example",
        audience: "atelier-lock",
        groupRoleMap: { editors: "editor" },
      },
    });

    service.updateProvider({
      tenantId: "tenant-lock",
      id: row.id,
      input: { expectedVersion: 1, status: "active" },
    });

    let caught: unknown;
    try {
      service.updateProvider({
        tenantId: "tenant-lock",
        id: row.id,
        input: { expectedVersion: 1, status: "paused" },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OptimisticLockError);
    if (caught instanceof OptimisticLockError) {
      expect(caught.code).toBe("VERSION_CONFLICT");
      expect(caught.expectedVersion).toBe(1);
      expect(caught.actualVersion).toBe(2);
    }
  });

  it("enforces strict cross-tenant isolation across providers and audit chains", () => {
    const { row } = service.createProvider({
      tenantId: "tenant-one",
      idempotencyKey: "idem-iso-1",
      input: {
        providerType: "saml",
        issuerUrl: "https://idp.one.example",
        audience: "atelier-one",
        groupRoleMap: { admins: "admin" },
      },
    });

    service.syncScimEvent({
      tenantId: "tenant-one",
      providerId: row.id,
      input: {
        operation: "user.provision",
        externalUserId: "u-one",
        email: "u@one.example",
        groups: ["admins"],
      },
    });

    expect(service.getProvider("tenant-two", row.id)).toBeNull();
    expect(service.listProviders("tenant-two")).toHaveLength(0);
    expect(
      service.updateProvider({
        tenantId: "tenant-two",
        id: row.id,
        input: { expectedVersion: 1, status: "disabled" },
      }),
    ).toBeNull();
    expect(
      service.softDeleteProvider({ tenantId: "tenant-two", id: row.id }),
    ).toEqual({ deleted: false });
    expect(service.listAuditChain("tenant-two")).toHaveLength(0);
    expect(() =>
      service.syncScimEvent({
        tenantId: "tenant-two",
        providerId: row.id,
        input: {
          operation: "user.provision",
          externalUserId: "u-two",
          email: "u@two.example",
          groups: ["admins"],
        },
      }),
    ).toThrow();
  });

  it("formats SSE stream with provider CloudEvent snapshot and audit entries", () => {
    const { row } = service.createProvider({
      tenantId: "tenant-sse",
      idempotencyKey: "idem-sse-1",
      input: {
        providerType: "oidc",
        issuerUrl: "https://idp.sse.example",
        audience: "atelier-sse",
        groupRoleMap: { ops: "admin" },
      },
    });

    service.syncScimEvent({
      tenantId: "tenant-sse",
      providerId: row.id,
      input: {
        operation: "user.provision",
        externalUserId: "ops-1",
        email: "ops1@sse.example",
        groups: ["ops"],
      },
    });

    const sse = service.streamSse("tenant-sse", row.id);
    expect(sse).toContain(`event: ${CLOUD_EVENT_TYPE}`);
    expect(sse).toContain("event: audit.entry");
    expect(sse).toContain(row.id);
    expect(sse).toContain("auditChainValid");
  });

  it("signs and verifies SSO assertions using HMAC-SHA256", () => {
    const payload = JSON.stringify({
      sub: "user-123",
      iss: "https://idp.example",
      aud: "atelier",
    });
    const sig = signSsoAssertion(payload, "unit-test-secret-key");

    expect(verifySsoAssertion(payload, sig, "unit-test-secret-key")).toBe(true);
    expect(service.verifyAssertion(payload, sig)).toBe(true);
    expect(verifySsoAssertion(`${payload} `, sig, "unit-test-secret-key")).toBe(
      false,
    );
    expect(verifySsoAssertion(payload, sig, "wrong-secret")).toBe(false);
  });
});
