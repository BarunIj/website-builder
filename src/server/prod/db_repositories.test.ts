import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../../db/prod_schema";
import { sha256Hex } from "../auth/prod_auth_guard";
import {
  createProdSqliteDb,
  DrizzleApiKeyRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  type ProdDb,
} from "./db_repositories";
import {
  buildCloudEvent,
  decryptAes256Gcm,
  encryptAes256Gcm,
  formatSseStream,
  hmacSha256Hex,
  sha256Checksum,
  TenantCircuitBreaker,
  TenantRateLimiter,
  validateDagKahn,
  verifyHmacSha256Hex,
} from "./runtime_primitives";

const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;

function flipFirstByteBase64(b64: string): string {
  const buf = Buffer.from(b64, "base64");
  buf[0] = (buf[0] ?? 0) ^ 0xff;
  return buf.toString("base64");
}

describe("Drizzle DB Repositories (Prod SQLite)", () => {
  let db: ProdDb;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
  });

  afterEach(() => {
    db.$client.close();
  });

  describe("DrizzleApiKeyRepository", () => {
    it("persists and retrieves an active API key by its SHA-256 hash", async () => {
      const repo = new DrizzleApiKeyRepository(db);
      const rawKey = "wb_live_test_secret_key_9f8e7d6c5b4a";
      const keyHash = sha256Hex(rawKey);
      const nowMs = 1_750_000_000_000;
      const expiresAt = nowMs + 86_400_000;

      await repo.createKey({
        keyId: "key_01",
        keyHash,
        tenantId: "tenant_a",
        actorId: "actor_admin_1",
        roles: ["editor", "admin"],
        expiresAt,
        nowMs,
      });

      const found = await repo.findActiveByKeyHash(keyHash);
      expect(found).not.toBeNull();
      expect(found).toEqual({
        keyId: "key_01",
        tenantId: "tenant_a",
        actorId: "actor_admin_1",
        roles: ["editor", "admin"],
        revokedAt: null,
        expiresAt,
      });
    });

    it("returns null for an unknown SHA-256 key hash", async () => {
      const repo = new DrizzleApiKeyRepository(db);
      const missingHash = sha256Hex("wb_live_nonexistent_key");

      const found = await repo.findActiveByKeyHash(missingHash);
      expect(found).toBeNull();
    });
  });

  describe("DrizzleFeatureStateRepository & DrizzleUsageLedgerRepository", () => {
    it("creates a row with a real SHA-256 auditChecksum and version 1", () => {
      const repo = new DrizzleFeatureStateRepository(
        db,
        schema.websiteBuilderCoreF01StateF01,
      );
      const payload = { pageTitle: "Landing", blocks: ["hero", "pricing"] };
      const nowMs = 1_750_000_001_000;

      const result = repo.create({
        id: "row_f01_001",
        tenantId: "tenant_a",
        idempotencyKey: "idem_create_001",
        status: "active",
        payload,
        nowMs,
      });

      expect(result.deduplicated).toBe(false);
      expect(result.row.id).toBe("row_f01_001");
      expect(result.row.tenantId).toBe("tenant_a");
      expect(result.row.idempotencyKey).toBe("idem_create_001");
      expect(result.row.status).toBe("active");
      expect(result.row.version).toBe(1);
      expect(result.row.deletedAt).toBeNull();
      expect(result.row.createdAt).toBe(nowMs);
      expect(result.row.updatedAt).toBe(nowMs);
      expect(result.row.auditChecksum).toMatch(SHA256_HEX_REGEX);
      expect(result.row.auditChecksum).toBe(
        sha256Checksum({
          id: "row_f01_001",
          tenantId: "tenant_a",
          idempotencyKey: "idem_create_001",
          status: "active",
          payload,
          version: 1,
        }),
      );
    });

    it("deduplicates repeated (tenantId, idempotencyKey) and isolates keys across tenants", () => {
      const repo = new DrizzleFeatureStateRepository(
        db,
        schema.websiteBuilderCoreF02StateF02,
      );

      const first = repo.create({
        tenantId: "tenant_a",
        idempotencyKey: "idem_dup_001",
        status: "queued",
        payload: { step: 1 },
        nowMs: 1_750_000_002_000,
      });

      const second = repo.create({
        tenantId: "tenant_a",
        idempotencyKey: "idem_dup_001",
        status: "completed",
        payload: { step: 2 },
        nowMs: 1_750_000_003_000,
      });

      expect(first.deduplicated).toBe(false);
      expect(second.deduplicated).toBe(true);
      expect(second.row.id).toBe(first.row.id);
      expect(second.row.auditChecksum).toBe(first.row.auditChecksum);
      expect(second.row.version).toBe(1);
      expect(JSON.parse(second.row.payloadJson)).toEqual({ step: 1 });

      // Same idempotencyKey under a different tenant must create a distinct row
      const otherTenant = repo.create({
        tenantId: "tenant_b",
        idempotencyKey: "idem_dup_001",
        status: "queued",
        payload: { step: 1 },
        nowMs: 1_750_000_004_000,
      });
      expect(otherTenant.deduplicated).toBe(false);
      expect(otherTenant.row.id).not.toBe(first.row.id);
      expect(otherTenant.row.tenantId).toBe("tenant_b");
    });

    it("enforces strict tenant isolation and detects cross-tenant ownership for IDOR 403", () => {
      const repo = new DrizzleFeatureStateRepository(
        db,
        schema.websiteBuilderCoreF03StateF03,
      );

      const rowA1 = repo.create({
        tenantId: "tenant_a",
        idempotencyKey: "idem_a_1",
        status: "active",
        payload: { owner: "a", seq: 1 },
        nowMs: 1_750_000_010_000,
      }).row;

      const rowA2 = repo.create({
        tenantId: "tenant_a",
        idempotencyKey: "idem_a_2",
        status: "active",
        payload: { owner: "a", seq: 2 },
        nowMs: 1_750_000_011_000,
      }).row;

      const rowB1 = repo.create({
        tenantId: "tenant_b",
        idempotencyKey: "idem_b_1",
        status: "active",
        payload: { owner: "b", seq: 1 },
        nowMs: 1_750_000_012_000,
      }).row;

      // Cross-tenant findById must return null
      expect(repo.findById("tenant_b", rowA1.id)).toBeNull();
      expect(repo.findById("tenant_a", rowB1.id)).toBeNull();

      // Same-tenant findById succeeds
      expect(repo.findById("tenant_a", rowA1.id)?.id).toBe(rowA1.id);
      expect(repo.findById("tenant_b", rowB1.id)?.id).toBe(rowB1.id);

      // listByTenant only returns caller's rows
      const listA = repo.listByTenant("tenant_a");
      expect(listA.map((r) => r.id)).toEqual([rowA2.id, rowA1.id]);
      expect(listA.every((r) => r.tenantId === "tenant_a")).toBe(true);

      const listB = repo.listByTenant("tenant_b");
      expect(listB.map((r) => r.id)).toEqual([rowB1.id]);

      // findOwnerTenantById detects owner for IDOR 403 handling
      expect(repo.findOwnerTenantById(rowA1.id)).toBe("tenant_a");
      expect(repo.findOwnerTenantById(rowB1.id)).toBe("tenant_b");
      expect(repo.findOwnerTenantById("nonexistent_row_id")).toBeNull();
    });

    it("enforces optimistic locking, chains auditChecksum on version increment, and rejects stale expectedVersion", () => {
      const repo = new DrizzleFeatureStateRepository(
        db,
        schema.websiteBuilderCoreF04StateF04,
      );

      const created = repo.create({
        tenantId: "tenant_a",
        idempotencyKey: "idem_lock_001",
        status: "draft",
        payload: { revision: 1, theme: "light" },
        nowMs: 1_750_000_020_000,
      }).row;

      const updatedPayload = { revision: 2, theme: "dark" };
      const updated = repo.updateWithOptimisticLock({
        tenantId: "tenant_a",
        id: created.id,
        expectedVersion: 1,
        status: "published",
        payload: updatedPayload,
        nowMs: 1_750_000_025_000,
      });

      expect(updated).not.toBeNull();
      expect(updated!.version).toBe(2);
      expect(updated!.status).toBe("published");
      expect(JSON.parse(updated!.payloadJson)).toEqual(updatedPayload);
      expect(updated!.auditChecksum).toMatch(SHA256_HEX_REGEX);
      expect(updated!.auditChecksum).not.toBe(created.auditChecksum);
      expect(updated!.auditChecksum).toBe(
        sha256Checksum({
          id: created.id,
          tenantId: created.tenantId,
          idempotencyKey: created.idempotencyKey,
          status: "published",
          payload: updatedPayload,
          version: 2,
          previousChecksum: created.auditChecksum,
        }),
      );

      // Stale expectedVersion (1 when row is now at version 2) must throw OptimisticLockError
      let caughtError: unknown;
      try {
        repo.updateWithOptimisticLock({
          tenantId: "tenant_a",
          id: created.id,
          expectedVersion: 1,
          status: "archived",
          nowMs: 1_750_000_030_000,
        });
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeInstanceOf(OptimisticLockError);
      const lockErr = caughtError as OptimisticLockError;
      expect(lockErr.code).toBe("VERSION_CONFLICT");
      expect(lockErr.expectedVersion).toBe(1);
      expect(lockErr.actualVersion).toBe(2);

      // Cross-tenant update attempt returns null without modifying the row
      const crossTenantUpdate = repo.updateWithOptimisticLock({
        tenantId: "tenant_b",
        id: created.id,
        expectedVersion: 2,
        status: "hijacked",
      });
      expect(crossTenantUpdate).toBeNull();
      expect(repo.findById("tenant_a", created.id)?.status).toBe("published");
    });

    it("hides soft-deleted rows while immutable DrizzleUsageLedgerRepository retains all entries with SHA-256 entryHash", () => {
      const stateRepo = new DrizzleFeatureStateRepository(
        db,
        schema.websiteBuilderCoreF05StateF05,
      );
      const ledgerRepo = new DrizzleUsageLedgerRepository(db);

      const created = stateRepo.create({
        tenantId: "tenant_a",
        idempotencyKey: "idem_soft_del_001",
        status: "active",
        payload: { site: "alpha" },
        nowMs: 1_750_000_040_000,
      }).row;

      const createLedgerEntry = ledgerRepo.record({
        tenantId: "tenant_a",
        actorId: "actor_1",
        featureId: "R36-F05",
        operation: "create",
        units: 2,
        latencyMs: 18,
        statusCode: 201,
        nowMs: 1_750_000_040_050,
      });

      // Another tenant's ledger entry must stay isolated
      ledgerRepo.record({
        tenantId: "tenant_b",
        actorId: "actor_2",
        featureId: "R36-F05",
        operation: "create",
        units: 1,
        latencyMs: 12,
        statusCode: 201,
        nowMs: 1_750_000_040_100,
      });

      // Cross-tenant softDelete must fail
      expect(
        stateRepo.softDelete({
          tenantId: "tenant_b",
          id: created.id,
          nowMs: 1_750_000_041_000,
        }),
      ).toBe(false);

      // Owning-tenant softDelete succeeds once and hides row from reads
      expect(
        stateRepo.softDelete({
          tenantId: "tenant_a",
          id: created.id,
          nowMs: 1_750_000_042_000,
        }),
      ).toBe(true);
      expect(
        stateRepo.softDelete({
          tenantId: "tenant_a",
          id: created.id,
          nowMs: 1_750_000_043_000,
        }),
      ).toBe(false);

      const deleteLedgerEntry = ledgerRepo.record({
        tenantId: "tenant_a",
        actorId: "actor_1",
        featureId: "R36-F05",
        operation: "soft_delete",
        units: 1,
        latencyMs: 9,
        statusCode: 200,
        nowMs: 1_750_000_042_050,
      });

      expect(stateRepo.findById("tenant_a", created.id)).toBeNull();
      expect(stateRepo.listByTenant("tenant_a")).toEqual([]);
      expect(stateRepo.findOwnerTenantById(created.id)).toBeNull();

      // Immutable usage ledger still retains all recorded entries for tenant_a
      const tenantALedger = ledgerRepo.listByTenant("tenant_a", "R36-F05");
      expect(tenantALedger).toHaveLength(2);
      expect(tenantALedger.map((e) => e.id)).toEqual([
        deleteLedgerEntry.id,
        createLedgerEntry.id,
      ]);

      for (const entry of tenantALedger) {
        expect(entry.entryHash).toMatch(SHA256_HEX_REGEX);
        expect(entry.entryHash).toBe(
          sha256Checksum({
            id: entry.id,
            tenantId: entry.tenantId,
            actorId: entry.actorId,
            featureId: entry.featureId,
            operation: entry.operation,
            units: entry.units,
            latencyMs: entry.latencyMs,
            statusCode: entry.statusCode,
            createdAt: entry.createdAt,
          }),
        );
      }

      const tenantBLedger = ledgerRepo.listByTenant("tenant_b");
      expect(tenantBLedger).toHaveLength(1);
      expect(tenantBLedger[0]?.tenantId).toBe("tenant_b");
    });
  });
});

describe("runtime_primitives", () => {
  describe("AES-256-GCM encryption", () => {
    it("round-trips plaintext and rejects tampered ciphertext, auth tag, IV, or wrong key", () => {
      const plaintext = JSON.stringify({
        secretToken: "tok_live_987654321",
        note: "utf8-check-✓",
      });
      const keyMaterial = "super-strong-prod-key-material-32bytes!";

      const envelope = encryptAes256Gcm(plaintext, keyMaterial);
      expect(envelope.alg).toBe("aes-256-gcm");
      expect(envelope.ivBase64.length).toBeGreaterThan(0);
      expect(envelope.tagBase64.length).toBeGreaterThan(0);
      expect(envelope.ciphertextBase64.length).toBeGreaterThan(0);

      const decrypted = decryptAes256Gcm(envelope, keyMaterial);
      expect(decrypted).toBe(plaintext);

      // Tampered ciphertext must throw
      expect(() =>
        decryptAes256Gcm(
          {
            ...envelope,
            ciphertextBase64: flipFirstByteBase64(envelope.ciphertextBase64),
          },
          keyMaterial,
        ),
      ).toThrow();

      // Tampered auth tag must throw
      expect(() =>
        decryptAes256Gcm(
          {
            ...envelope,
            tagBase64: flipFirstByteBase64(envelope.tagBase64),
          },
          keyMaterial,
        ),
      ).toThrow();

      // Tampered IV must throw
      expect(() =>
        decryptAes256Gcm(
          {
            ...envelope,
            ivBase64: flipFirstByteBase64(envelope.ivBase64),
          },
          keyMaterial,
        ),
      ).toThrow();

      // Wrong key material must throw
      expect(() =>
        decryptAes256Gcm(envelope, "completely-different-key-material"),
      ).toThrow();
    });
  });

  describe("HMAC-SHA256 signing and verification", () => {
    it("verifies valid signatures and rejects tampered payloads, digests, or secrets", () => {
      const payload = '{"event":"publish","siteId":"site_42"}';
      const secret = "webhook-signing-secret-prod-001";

      const sig = hmacSha256Hex(payload, secret);
      expect(sig).toMatch(SHA256_HEX_REGEX);
      expect(verifyHmacSha256Hex(payload, sig, secret)).toBe(true);

      // Tampered payload
      expect(
        verifyHmacSha256Hex(
          '{"event":"publish","siteId":"site_99"}',
          sig,
          secret,
        ),
      ).toBe(false);

      // Tampered signature (flip last hex char)
      const lastChar = sig.endsWith("0") ? "1" : "0";
      const tamperedSig = `${sig.slice(0, -1)}${lastChar}`;
      expect(verifyHmacSha256Hex(payload, tamperedSig, secret)).toBe(false);

      // Wrong secret
      expect(verifyHmacSha256Hex(payload, sig, "wrong-secret")).toBe(false);

      // Mismatched length digest
      expect(verifyHmacSha256Hex(payload, sig.slice(0, 16), secret)).toBe(
        false,
      );
    });
  });

  describe("validateDagKahn", () => {
    it("produces deterministic topological order on a valid DAG", () => {
      const result = validateDagKahn([
        { id: "deploy", dependsOn: ["build_css", "build_js"] },
        { id: "build_js", dependsOn: ["fetch_schema"] },
        { id: "build_css", dependsOn: ["fetch_schema"] },
        { id: "fetch_schema", dependsOn: [] },
      ]);

      expect(result.valid).toBe(true);
      expect(result.cycleNodes).toEqual([]);
      expect(result.order).toEqual([
        "fetch_schema",
        "build_css",
        "build_js",
        "deploy",
      ]);
    });

    it("detects cycles on a cyclic graph (A -> B -> A) and rejects unknown dependencies", () => {
      const cyclic = validateDagKahn([
        { id: "A", dependsOn: ["B"] },
        { id: "B", dependsOn: ["A"] },
      ]);

      expect(cyclic.valid).toBe(false);
      expect(cyclic.order).toEqual([]);
      expect(cyclic.cycleNodes).toEqual(["A", "B"]);

      const missingDep = validateDagKahn([
        { id: "A", dependsOn: ["NON_EXISTENT"] },
      ]);
      expect(missingDep.valid).toBe(false);
      expect(missingDep.order).toEqual([]);
      expect(missingDep.cycleNodes).toEqual(["A", "NON_EXISTENT"]);
    });
  });

  describe("TenantCircuitBreaker", () => {
    it("opens after 5 failures in 30s for tenant A while tenant B stays closed, then recovers after cooldown", () => {
      let now = 1_750_000_100_000;
      const breaker = new TenantCircuitBreaker(5, 30_000, 30_000, () => now);

      for (let i = 0; i < 4; i += 1) {
        now += 1_000;
        expect(breaker.recordFailure("tenant_a")).toBe(false);
        expect(breaker.isOpen("tenant_a")).toBe(false);
      }

      // 5th failure within 30s trips the breaker for tenant_a
      now += 1_000;
      expect(breaker.recordFailure("tenant_a")).toBe(true);
      expect(breaker.isOpen("tenant_a")).toBe(true);

      // tenant_b remains completely isolated and closed
      expect(breaker.isOpen("tenant_b")).toBe(false);
      expect(breaker.recordFailure("tenant_b")).toBe(false);
      expect(breaker.isOpen("tenant_b")).toBe(false);

      // Still open just before cooldown expires
      now += 29_999;
      expect(breaker.isOpen("tenant_a")).toBe(true);

      // Closes once cooldown has elapsed
      now += 1;
      expect(breaker.isOpen("tenant_a")).toBe(false);

      // recordSuccess clears failure history
      breaker.recordSuccess("tenant_a");
      expect(breaker.isOpen("tenant_a")).toBe(false);
    });
  });

  describe("TenantRateLimiter", () => {
    it("exhausts bucket for tenant A with retryAfterSec >= 1 while tenant B stays allowed, then refills over time", () => {
      let now = 1_750_000_200_000;
      const limiter = new TenantRateLimiter(3, 1, () => now);

      expect(limiter.consume("tenant_a")).toEqual({
        allowed: true,
        remaining: 2,
        retryAfterSec: 0,
      });
      expect(limiter.consume("tenant_a")).toEqual({
        allowed: true,
        remaining: 1,
        retryAfterSec: 0,
      });
      expect(limiter.consume("tenant_a")).toEqual({
        allowed: true,
        remaining: 0,
        retryAfterSec: 0,
      });

      const blocked = limiter.consume("tenant_a");
      expect(blocked.allowed).toBe(false);
      expect(blocked.remaining).toBe(0);
      expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(1);

      // tenant_b is unaffected and allowed
      const tenantBResult = limiter.consume("tenant_b");
      expect(tenantBResult.allowed).toBe(true);
      expect(tenantBResult.remaining).toBe(2);
      expect(tenantBResult.retryAfterSec).toBe(0);

      // Advance clock by retryAfterSec seconds -> tenant_a refills and is allowed again
      now += blocked.retryAfterSec * 1_000;
      const refilled = limiter.consume("tenant_a");
      expect(refilled.allowed).toBe(true);
      expect(refilled.retryAfterSec).toBe(0);
    });
  });

  describe("CloudEvents 1.0 & SSE framing", () => {
    it("builds a valid CloudEvents 1.0 envelope and formats valid SSE frames", () => {
      const fixedNow = Date.UTC(2026, 11, 19, 12, 0, 0);
      const event = buildCloudEvent({
        type: "com.websitebuilder.site.published",
        source: "/tenants/tenant_a/sites/site_1",
        subject: "site_1",
        data: { version: 2, url: "https://site1.example.com" },
        nowMs: fixedNow,
      });

      expect(event.specversion).toBe("1.0");
      expect(event.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(event.source).toBe("/tenants/tenant_a/sites/site_1");
      expect(event.type).toBe("com.websitebuilder.site.published");
      expect(event.subject).toBe("site_1");
      expect(event.time).toBe("2026-12-19T12:00:00.000Z");
      expect(event.datacontenttype).toBe("application/json");
      expect(event.data).toEqual({
        version: 2,
        url: "https://site1.example.com",
      });

      const sse = formatSseStream([
        { id: event.id, event: event.type, data: event },
        { event: "heartbeat", data: { ok: true } },
      ]);

      const expectedFrame1 = `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
      const expectedFrame2 = `event: heartbeat\ndata: {"ok":true}\n\n`;
      expect(sse).toBe(`${expectedFrame1}${expectedFrame2}`);
    });
  });
});
