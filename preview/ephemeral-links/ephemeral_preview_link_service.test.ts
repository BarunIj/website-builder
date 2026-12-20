import { describe, expect, it } from "vitest";
import {
  OptimisticLockError,
  createProdSqliteDb,
} from "../../src/server/prod/db_repositories";
import { EphemeralPreviewLinkService } from "./ephemeral_preview_link_service";

function createTestFixture(initialNow = 1_700_000_000_000) {
  let clock = initialNow;
  const db = createProdSqliteDb(":memory:");
  const service = new EphemeralPreviewLinkService(db, undefined, () => clock);
  return {
    db,
    service,
    getNow: () => clock,
    advanceMs: (delta: number) => {
      clock += delta;
    },
  };
}

describe("EphemeralPreviewLinkService (R36-F65)", () => {
  it("supports CRUD lifecycle and idempotency", () => {
    const { service } = createTestFixture();

    const created = service.createLink("tenant-a", "actor-1", {
      idempotencyKey: "idem-crud-1",
      name: "Landing Page Preview",
      projectId: "proj-1",
      tunnelMode: "cloudflared_quick",
      ttlSeconds: 1800,
      snapshotUrl: "https://snapshot.pages.dev/proj-1",
      notes: "Client sign-off round 1",
    });

    expect(created.deduplicated).toBe(false);
    expect(created.record.version).toBe(1);
    expect(created.record.payload.name).toBe("Landing Page Preview");

    const dedup = service.createLink("tenant-a", "actor-1", {
      idempotencyKey: "idem-crud-1",
      name: "Duplicate Should Return Existing",
      ttlSeconds: 600,
    });
    expect(dedup.deduplicated).toBe(true);
    expect(dedup.record.id).toBe(created.record.id);

    const fetched = service.getLink("tenant-a", created.record.id);
    expect(fetched).not.toBeNull();
    expect(fetched?.id).toBe(created.record.id);

    const list = service.listLinks("tenant-a");
    expect(list).toHaveLength(1);

    const updated = service.updateLink(
      "tenant-a",
      "actor-1",
      created.record.id,
      {
        expectedVersion: 1,
        name: "Landing Page Preview v2",
        ttlSeconds: 3600,
      },
    );
    expect(updated).not.toBeNull();
    expect(updated?.version).toBe(2);
    expect(updated?.payload.name).toBe("Landing Page Preview v2");
    expect(updated?.payload.ttlSeconds).toBe(3600);
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const { service } = createTestFixture();
    const { record } = service.createLink("tenant-a", "actor-1", {
      idempotencyKey: "idem-lock-1",
      name: "Lock Test",
    });

    service.updateLink("tenant-a", "actor-1", record.id, {
      expectedVersion: 1,
      name: "Lock Test v2",
    });

    try {
      service.updateLink("tenant-a", "actor-1", record.id, {
        expectedVersion: 1,
        name: "Stale Update",
      });
      expect.unreachable("Expected OptimisticLockError");
    } catch (err) {
      expect(err).toBeInstanceOf(OptimisticLockError);
      expect((err as OptimisticLockError).code).toBe("VERSION_CONFLICT");
      expect((err as OptimisticLockError).expectedVersion).toBe(1);
      expect((err as OptimisticLockError).actualVersion).toBe(2);
    }
  });

  it("soft deletes preview links", () => {
    const { service } = createTestFixture();
    const { record } = service.createLink("tenant-a", "actor-1", {
      idempotencyKey: "idem-del-1",
      name: "Delete Test",
    });

    expect(service.deleteLink("tenant-a", "actor-1", record.id)).toBe(true);
    expect(service.getLink("tenant-a", record.id)).toBeNull();
    expect(service.listLinks("tenant-a")).toHaveLength(0);
    expect(service.deleteLink("tenant-a", "actor-1", record.id)).toBe(false);
  });

  it("enforces strict cross-tenant isolation", () => {
    const { service } = createTestFixture();
    const { record } = service.createLink("tenant-a", "actor-a", {
      idempotencyKey: "idem-iso-1",
      name: "Tenant A Secret Preview",
    });
    const minted = service.mintSignedToken("tenant-a", "actor-a", record.id);

    expect(service.getLink("tenant-b", record.id)).toBeNull();
    expect(service.listLinks("tenant-b")).toHaveLength(0);
    expect(
      service.updateLink("tenant-b", "actor-b", record.id, {
        expectedVersion: 1,
        name: "Hijacked",
      }),
    ).toBeNull();
    expect(service.deleteLink("tenant-b", "actor-b", record.id)).toBe(false);
    expect(() =>
      service.mintSignedToken("tenant-b", "actor-b", record.id),
    ).toThrow();

    const deniedVerify = service.verifyAccess("tenant-b", record.id, {
      token: minted.encryptedToken,
      signature: minted.signature,
    });
    expect(deniedVerify.allowed).toBe(false);
    expect(deniedVerify.reason).toBe("link_not_found");
    expect(service.listAccesses("tenant-b", record.id)).toHaveLength(1);
    expect(service.listAccesses("tenant-a", record.id)).toHaveLength(0);
  });

  it("mints and verifies AES-256-GCM encrypted signed tokens", () => {
    const { service, getNow } = createTestFixture();
    const { record } = service.createLink("tenant-a", "actor-1", {
      idempotencyKey: "idem-aes-1",
      name: "Client Sign-Off",
      ttlSeconds: 600,
    });

    const minted = service.mintSignedToken("tenant-a", "actor-1", record.id);
    expect(minted.encryptedToken.split(".")).toHaveLength(3);
    expect(minted.signature).toMatch(/^[a-f0-9]{64}$/);
    expect(minted.tokenSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(minted.expiresAtMs).toBe(getNow() + 600_000);
    expect(minted.previewUrl).toContain("token=");
    expect(minted.previewUrl).toContain("sig=");

    const verified = service.verifyAccess("tenant-a", record.id, {
      token: minted.encryptedToken,
      signature: minted.signature,
    });
    expect(verified.allowed).toBe(true);
    expect(verified.reason).toBe("allowed");
    expect(verified.accessMode).toBe("cloudflared_quick");
    expect(verified.fallbackUsed).toBe(false);

    // Packed token format (iv.tag.ct.sig) also works
    const packedVerified = service.verifyAccess("tenant-a", record.id, {
      token: `${minted.encryptedToken}.${minted.signature}`,
    });
    expect(packedVerified.allowed).toBe(true);
  });

  it("rejects tampered tokens and invalid signatures", () => {
    const { service } = createTestFixture();
    const { record } = service.createLink("tenant-a", "actor-1", {
      idempotencyKey: "idem-tamper-1",
      name: "Tamper Test",
    });
    const minted = service.mintSignedToken("tenant-a", "actor-1", record.id);

    const flippedChar = minted.encryptedToken.endsWith("A") ? "B" : "A";
    const tamperedToken = `${minted.encryptedToken.slice(0, -1)}${flippedChar}`;

    const res = service.verifyAccess("tenant-a", record.id, {
      token: tamperedToken,
      signature: minted.signature,
    });
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe("invalid_signature");

    const badSig = "0".repeat(64);
    const resBadSig = service.verifyAccess("tenant-a", record.id, {
      token: minted.encryptedToken,
      signature: badSig,
    });
    expect(resBadSig.allowed).toBe(false);
    expect(resBadSig.reason).toBe("invalid_signature");
  });

  it("rejects expired TTL tokens", () => {
    const { service, advanceMs } = createTestFixture();
    const { record } = service.createLink("tenant-a", "actor-1", {
      idempotencyKey: "idem-ttl-1",
      name: "TTL Test",
      ttlSeconds: 120,
    });
    const minted = service.mintSignedToken("tenant-a", "actor-1", record.id);

    advanceMs(120_000);

    const res = service.verifyAccess("tenant-a", record.id, {
      token: minted.encryptedToken,
      signature: minted.signature,
    });
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe("token_expired");
  });

  it("enforces optional password verification", () => {
    const { service } = createTestFixture();
    const { record } = service.createLink("tenant-a", "actor-1", {
      idempotencyKey: "idem-pw-1",
      name: "Protected Preview",
    });
    const minted = service.mintSignedToken(
      "tenant-a",
      "actor-1",
      record.id,
      "s3cr3t-client-pass",
    );

    const missingPw = service.verifyAccess("tenant-a", record.id, {
      token: minted.encryptedToken,
      signature: minted.signature,
    });
    expect(missingPw.allowed).toBe(false);
    expect(missingPw.reason).toBe("password_required");

    const wrongPw = service.verifyAccess("tenant-a", record.id, {
      token: minted.encryptedToken,
      signature: minted.signature,
      password: "wrong-password",
    });
    expect(wrongPw.allowed).toBe(false);
    expect(wrongPw.reason).toBe("invalid_password");

    const okPw = service.verifyAccess("tenant-a", record.id, {
      token: minted.encryptedToken,
      signature: minted.signature,
      password: "s3cr3t-client-pass",
    });
    expect(okPw.allowed).toBe(true);
    expect(okPw.reason).toBe("allowed");
  });

  it("falls back to cf_pages_snapshot when laptopAsleep is true and persists access ledger", () => {
    const { service } = createTestFixture();
    const { record } = service.createLink("tenant-a", "actor-1", {
      idempotencyKey: "idem-fallback-1",
      name: "Fallback Preview",
      tunnelMode: "cloudflared_quick",
      snapshotUrl: "https://fallback.pages.dev/site-1",
    });
    const minted = service.mintSignedToken("tenant-a", "actor-1", record.id);

    const fallbackRes = service.verifyAccess("tenant-a", record.id, {
      token: minted.encryptedToken,
      signature: minted.signature,
      laptopAsleep: true,
    });
    expect(fallbackRes.allowed).toBe(true);
    expect(fallbackRes.accessMode).toBe("cf_pages_snapshot");
    expect(fallbackRes.fallbackUsed).toBe(true);
    expect(fallbackRes.reason).toBe("fallback_cf_pages_laptop_asleep");
    expect(fallbackRes.previewUrl).toBe("https://fallback.pages.dev/site-1");

    const deniedRes = service.verifyAccess("tenant-a", record.id, {
      token: minted.encryptedToken,
      signature: "f".repeat(64),
    });
    expect(deniedRes.allowed).toBe(false);

    const accesses = service.listAccesses("tenant-a", record.id);
    expect(accesses).toHaveLength(2);
    expect(
      accesses.some(
        (a) => a.allowed === 1 && a.accessMode === "cf_pages_snapshot",
      ),
    ).toBe(true);
    expect(
      accesses.some((a) => a.allowed === 0 && a.reason === "invalid_signature"),
    ).toBe(true);
    for (const a of accesses) {
      expect(a.tokenSha256).toBe(minted.tokenSha256);
    }
  });
});
