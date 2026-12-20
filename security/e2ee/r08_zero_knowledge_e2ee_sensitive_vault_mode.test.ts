import { describe, expect, it } from "vitest";
import { websiteBuilderSecurityAuditLedgerF18 } from "../../src/db/prod_schema";
import {
  createProdSqliteDb,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  DrizzleVaultEnvelopeRepository,
  OptimisticLockError,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  evaluateRebacVaultAccess,
  F18_CONTRACT,
  sealVaultEnvelope,
  unsealVaultEnvelope,
  VaultCryptoError,
} from "./r08_zero_knowledge_e2ee_sensitive_vault_mode_adapter";
import {
  E2eeVaultCreateSchema,
  F18_CLOUD_EVENT_TYPE,
  F18_FEATURE_ID,
} from "./r08_zero_knowledge_e2ee_sensitive_vault_mode_schema";
import { R08ZeroKnowledgeE2eeVaultService } from "./r08_zero_knowledge_e2ee_sensitive_vault_mode_service";

function makeTestService() {
  const db = createProdSqliteDb(":memory:");
  const repo = new DrizzleFeatureStateRepository(
    db,
    websiteBuilderSecurityAuditLedgerF18,
  );
  const usageLedger = new DrizzleUsageLedgerRepository(db);
  const vaultEnvelopes = new DrizzleVaultEnvelopeRepository(db);
  const breaker = new TenantCircuitBreaker();
  const service = new R08ZeroKnowledgeE2eeVaultService(repo, usageLedger, {
    vaultEnvelopes,
    breaker,
  });
  return { db, repo, usageLedger, vaultEnvelopes, breaker, service };
}

describe("R36-F18 R08 Zero-Knowledge E2EE Sensitive Vault Mode", () => {
  it("seals and unseals a secret via AES-256-GCM roundtrip", async () => {
    const { service } = makeTestService();
    const secret = "sk_live_ultra_sensitive_secret_value_9911";
    const passphrase = "correct-horse-battery-staple";

    const input = E2eeVaultCreateSchema.parse({
      vaultKeyId: "key-payments-01",
      plaintextSecret: secret,
      clientPassphrase: passphrase,
      allowedSubjects: ["actor:owner", "team:sec:*"],
      keyVersion: 1,
    });

    const created = await service.create({
      tenantId: "tenant-alpha",
      actorId: "actor:owner",
      idempotencyKey: "idem-roundtrip-1",
      input,
    });

    expect(created.row.status).toBe("sealed");
    expect(created.envelope.algorithm).toBe("aes-256-gcm");
    expect(created.event.type).toBe(F18_CLOUD_EVENT_TYPE);
    expect(created.degraded).toBe(false);

    const unsealed = await service.unseal({
      tenantId: "tenant-alpha",
      actorId: "team:sec:alice",
      id: created.row.id,
      input: {
        envelopeId: created.envelope.id,
        clientPassphrase: passphrase,
        subject: "team:sec:alice",
      },
    });

    expect(unsealed.plaintext).toBe(secret);
    expect(unsealed.envelopeId).toBe(created.envelope.id);
    expect(unsealed.vaultKeyId).toBe("key-payments-01");
  });

  it("never stores plaintext secret or client passphrase in SQLite (zero-knowledge)", async () => {
    const { service, repo, vaultEnvelopes } = makeTestService();
    const secret = "ZERO_KNOWLEDGE_SENTINEL_PLAINTEXT_4242";
    const passphrase = "SUPER_SECRET_PASSPHRASE_8888";

    const created = await service.create({
      tenantId: "tenant-zk",
      actorId: "actor:owner",
      idempotencyKey: "idem-zk-1",
      input: E2eeVaultCreateSchema.parse({
        vaultKeyId: "key-zk-01",
        plaintextSecret: secret,
        clientPassphrase: passphrase,
        allowedSubjects: ["actor:owner"],
      }),
    });

    const storedRow = await repo.findById("tenant-zk", created.row.id);
    const storedEnvelope = await vaultEnvelopes.findById(
      "tenant-zk",
      created.envelope.id,
    );

    const serializedRow = JSON.stringify(storedRow);
    const serializedEnvelope = JSON.stringify(storedEnvelope);

    expect(serializedRow).not.toContain(secret);
    expect(serializedRow).not.toContain(passphrase);
    expect(serializedEnvelope).not.toContain(secret);
    expect(serializedEnvelope).not.toContain(passphrase);
    expect(serializedRow).toContain(F18_FEATURE_ID);
    expect(serializedRow).toContain(F18_CONTRACT);
  });

  it("rejects wrong passphrase with DECRYPTION_FAILED", async () => {
    const { service } = makeTestService();

    const created = await service.create({
      tenantId: "tenant-auth",
      actorId: "actor:owner",
      idempotencyKey: "idem-wrong-pass-1",
      input: E2eeVaultCreateSchema.parse({
        vaultKeyId: "key-auth-01",
        plaintextSecret: "top-secret-token",
        clientPassphrase: "valid-passphrase-1234",
        allowedSubjects: ["actor:owner"],
      }),
    });

    await expect(
      service.unseal({
        tenantId: "tenant-auth",
        actorId: "actor:owner",
        id: created.row.id,
        input: {
          envelopeId: created.envelope.id,
          clientPassphrase: "wrong-passphrase-9999",
          subject: "actor:owner",
        },
      }),
    ).rejects.toMatchObject({
      name: "VaultCryptoError",
      code: "DECRYPTION_FAILED",
    });
  });

  it("rejects tampered ciphertext or authTag with DECRYPTION_FAILED", () => {
    const sealed = sealVaultEnvelope({
      tenantId: "tenant-tamper",
      vaultKeyId: "key-tamper-01",
      plaintext: "integrity-protected-payload",
      passphrase: "tamper-test-passphrase",
      keyVersion: 1,
    });

    const ctBytes = Buffer.from(sealed.ciphertextBase64, "base64");
    ctBytes[0] = ctBytes[0] ^ 0xff;
    const tamperedCtBase64 = ctBytes.toString("base64");

    expect(() =>
      unsealVaultEnvelope({
        tenantId: "tenant-tamper",
        vaultKeyId: "key-tamper-01",
        keyVersion: 1,
        ivBase64: sealed.ivBase64,
        authTagBase64: sealed.authTagBase64,
        ciphertextBase64: tamperedCtBase64,
        aadSha256: sealed.aadSha256,
        passphrase: "tamper-test-passphrase",
      }),
    ).toThrowError(VaultCryptoError);

    const tagBytes = Buffer.from(sealed.authTagBase64, "base64");
    tagBytes[tagBytes.length - 1] = tagBytes[tagBytes.length - 1] ^ 0x01;
    const tamperedTagBase64 = tagBytes.toString("base64");

    expect(() =>
      unsealVaultEnvelope({
        tenantId: "tenant-tamper",
        vaultKeyId: "key-tamper-01",
        keyVersion: 1,
        ivBase64: sealed.ivBase64,
        authTagBase64: tamperedTagBase64,
        ciphertextBase64: sealed.ciphertextBase64,
        aadSha256: sealed.aadSha256,
        passphrase: "tamper-test-passphrase",
      }),
    ).toThrowError(VaultCryptoError);
  });

  it("enforces cross-tenant AAD isolation and ReBAC subject denial", async () => {
    const sealed = sealVaultEnvelope({
      tenantId: "tenant-one",
      vaultKeyId: "shared-key-id",
      plaintext: "tenant-one-only-secret",
      passphrase: "shared-passphrase-1234",
      keyVersion: 1,
    });

    expect(() =>
      unsealVaultEnvelope({
        tenantId: "tenant-two",
        vaultKeyId: "shared-key-id",
        keyVersion: 1,
        ivBase64: sealed.ivBase64,
        authTagBase64: sealed.authTagBase64,
        ciphertextBase64: sealed.ciphertextBase64,
        aadSha256: sealed.aadSha256,
        passphrase: "shared-passphrase-1234",
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "AAD_MISMATCH",
      }),
    );

    const { service } = makeTestService();
    const created = await service.create({
      tenantId: "tenant-one",
      actorId: "actor:owner",
      idempotencyKey: "idem-rebac-1",
      input: E2eeVaultCreateSchema.parse({
        vaultKeyId: "key-rebac-01",
        plaintextSecret: "rebac-guarded-secret",
        clientPassphrase: "rebac-passphrase-1234",
        allowedSubjects: ["actor:owner"],
      }),
    });

    await expect(
      service.unseal({
        tenantId: "tenant-one",
        actorId: "actor:intruder",
        id: created.row.id,
        input: {
          envelopeId: created.envelope.id,
          clientPassphrase: "rebac-passphrase-1234",
          subject: "actor:intruder",
        },
      }),
    ).rejects.toMatchObject({
      name: "VaultCryptoError",
      code: "REBAC_DENIED",
    });

    expect(await service.findOwnerTenantById(created.row.id)).toBe(
      "tenant-one",
    );
  });

  it("throws OptimisticLockError on stale expectedVersion", async () => {
    const { service } = makeTestService();
    const created = await service.create({
      tenantId: "tenant-lock",
      actorId: "actor:owner",
      idempotencyKey: "idem-lock-1",
      input: E2eeVaultCreateSchema.parse({
        vaultKeyId: "key-lock-01",
        plaintextSecret: "versioned-secret",
        clientPassphrase: "version-passphrase-1234",
        allowedSubjects: ["actor:owner"],
      }),
    });

    const updated = await service.update({
      tenantId: "tenant-lock",
      actorId: "actor:owner",
      id: created.row.id,
      input: {
        expectedVersion: created.row.version,
        allowedSubjects: ["actor:owner", "team:ops:lead"],
        status: "rotated",
      },
    });
    expect(updated.version).toBe(created.row.version + 1);
    expect(updated.status).toBe("rotated");

    await expect(
      service.update({
        tenantId: "tenant-lock",
        actorId: "actor:owner",
        id: created.row.id,
        input: {
          expectedVersion: created.row.version,
          status: "revoked",
        },
      }),
    ).rejects.toBeInstanceOf(OptimisticLockError);
  });

  it("supports degraded fallback mode, SSE streaming, and envelope revocation on softDelete", async () => {
    const { service } = makeTestService();
    const created = await service.create({
      tenantId: "tenant-sse",
      actorId: "actor:owner",
      idempotencyKey: "idem-sse-1",
      input: E2eeVaultCreateSchema.parse({
        vaultKeyId: "key-sse-01",
        plaintextSecret: "degraded-mode-secret",
        clientPassphrase: "degraded-passphrase-1234",
        allowedSubjects: ["actor:owner"],
        simulateDegraded: true,
      }),
    });

    expect(created.degraded).toBe(true);
    expect(created.row.status).toBe("degraded_fallback");

    const sse = await service.streamSse("tenant-sse", created.row.id);
    expect(sse).toContain(`event: ${F18_CLOUD_EVENT_TYPE}`);
    expect(sse).toContain(created.row.id);
    expect(sse).not.toContain("degraded-mode-secret");

    const del = await service.softDelete({
      tenantId: "tenant-sse",
      actorId: "actor:owner",
      id: created.row.id,
    });
    expect(del.deleted).toBe(true);
    expect(del.envelopeRevoked).toBe(true);
  });

  it("meets < 6ms P99 ReBAC decision latency across 500 evaluations", () => {
    const allowedSubjects = Array.from(
      { length: 64 },
      (_, idx) => `team:unit-${idx}:member`,
    );
    const samples: number[] = [];

    for (let i = 0; i < 500; i += 1) {
      const target =
        i % 2 === 0 ? "team:unit-63:member" : "team:unauthorized:user";
      const result = evaluateRebacVaultAccess(allowedSubjects, target);
      expect(result.allowed).toBe(i % 2 === 0);
      samples.push(result.latencyMs);
    }

    samples.sort((a, b) => a - b);
    const p99Index = Math.min(
      samples.length - 1,
      Math.ceil(samples.length * 0.99) - 1,
    );
    const p99Ms = samples[p99Index];
    expect(p99Ms).toBeLessThan(6);
  });
});
