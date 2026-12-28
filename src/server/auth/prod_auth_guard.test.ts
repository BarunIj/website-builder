import { describe, expect, it } from "vitest";
import {
  type ApiKeyLookupRecord,
  type ApiKeyLookupRepository,
  authenticateAndAuthorize,
  sha256Hex,
  signBearerToken,
} from "./prod_auth_guard";

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

function createTestRepo(
  records: Map<string, ApiKeyLookupRecord>,
): ApiKeyLookupRepository {
  return {
    findActiveByKeyHash(hash: string) {
      return records.get(hash) ?? null;
    },
  };
}

describe("prod_auth_guard fail-closed authentication, tenant isolation, and RBAC", () => {
  const validKey = "wb_live_test_key_alpha_999";
  const records = new Map<string, ApiKeyLookupRecord>([
    [
      sha256Hex(validKey),
      {
        keyId: "key_01",
        tenantId: "tenant_alpha",
        actorId: "user_alice",
        roles: ["editor"],
        revokedAt: null,
        expiresAt: null,
      },
    ],
  ]);
  const apiKeyRepo = createTestRepo(records);

  it("authenticates valid API key via SHA-256 lookup and sets Cache-Control: no-store", async () => {
    const res = await authenticateAndAuthorize(
      { headers: { "x-api-key": validKey } },
      { apiKeyRepo, signingSecret: TEST_SECRET },
      { requiredRole: "editor", resourceTenantId: "tenant_alpha" },
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.principal.tenantId).toBe("tenant_alpha");
      expect(res.principal.actorId).toBe("user_alice");
      expect(res.principal.authMethod).toBe("api_key");
      expect(res.headers["Cache-Control"]).toBe("no-store");
    }
  });

  it("authenticates valid HMAC-SHA256 Bearer token", async () => {
    const now = 1_800_000_000_000;
    const token = signBearerToken(
      {
        sub: "user_bob",
        tid: "tenant_beta",
        roles: ["admin"],
        iat: Math.floor(now / 1000) - 10,
        exp: Math.floor(now / 1000) + 300,
      },
      TEST_SECRET,
    );
    const res = await authenticateAndAuthorize(
      { headers: { authorization: `Bearer ${token}` } },
      { apiKeyRepo, signingSecret: TEST_SECRET, nowMs: () => now },
      { requiredRole: "admin", resourceTenantId: "tenant_beta" },
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.principal.tenantId).toBe("tenant_beta");
      expect(res.principal.authMethod).toBe("bearer_hmac");
    }
  });

  it("rejects missing credentials with 401 UNAUTHENTICATED", async () => {
    const res = await authenticateAndAuthorize(
      { headers: {} },
      { apiKeyRepo, signingSecret: TEST_SECRET },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(401);
      expect(res.code).toBe("UNAUTHENTICATED");
      expect(res.headers["Cache-Control"]).toBe("no-store");
    }
  });

  it("rejects spoofed x-tenant-id / x-actor-id / x-actor-roles / x-actor-permissions headers even with a valid key", async () => {
    for (const header of [
      "x-tenant-id",
      "x-actor-id",
      "x-actor-roles",
      "x-actor-permissions",
    ]) {
      const res = await authenticateAndAuthorize(
        { headers: { "x-api-key": validKey, [header]: "spoofed" } },
        { apiKeyRepo, signingSecret: TEST_SECRET },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe(401);
        expect(res.code).toBe("SPOOFED_IDENTITY_HEADER");
      }
    }
  });

  it("rejects cross-tenant resource access with 403 TENANT_MISMATCH", async () => {
    const res = await authenticateAndAuthorize(
      { headers: { "x-api-key": validKey } },
      { apiKeyRepo, signingSecret: TEST_SECRET },
      { resourceTenantId: "tenant_other" },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(403);
      expect(res.code).toBe("TENANT_MISMATCH");
    }
  });

  it("rejects insufficient role with 403 FORBIDDEN_ROLE", async () => {
    const res = await authenticateAndAuthorize(
      { headers: { "x-api-key": validKey } },
      { apiKeyRepo, signingSecret: TEST_SECRET },
      { requiredRole: "admin" },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(403);
      expect(res.code).toBe("FORBIDDEN_ROLE");
    }
  });

  it("rejects expired or tampered Bearer tokens with 401", async () => {
    const now = 1_800_000_000_000;
    const expired = signBearerToken(
      {
        sub: "user_bob",
        tid: "tenant_beta",
        roles: ["admin"],
        iat: Math.floor(now / 1000) - 600,
        exp: Math.floor(now / 1000) - 10,
      },
      TEST_SECRET,
    );
    const resExpired = await authenticateAndAuthorize(
      { headers: { authorization: `Bearer ${expired}` } },
      { apiKeyRepo, signingSecret: TEST_SECRET, nowMs: () => now },
    );
    expect(resExpired.ok).toBe(false);
    if (!resExpired.ok) {
      expect(resExpired.status).toBe(401);
    }

    const tampered = `${expired.slice(0, -4)}AAAA`;
    const resTampered = await authenticateAndAuthorize(
      { headers: { authorization: `Bearer ${tampered}` } },
      { apiKeyRepo, signingSecret: TEST_SECRET, nowMs: () => now - 100_000 },
    );
    expect(resTampered.ok).toBe(false);
  });
});

it("rejects invalid role lists even when a valid role is present", async () => {
  const result = await authenticateAndAuthorize(
    { headers: { "x-api-key": "invalid-role-record" } },
    {
      apiKeyRepo: {
        findActiveByKeyHash: () => ({
          keyId: "key",
          tenantId: "one",
          actorId: "actor",
          roles: JSON.parse('["owner","unknown"]'),
          revokedAt: null,
          expiresAt: null,
        }),
      },
    },
    { requiredRole: "viewer" },
  );
  expect(result.ok).toBe(false);
});
