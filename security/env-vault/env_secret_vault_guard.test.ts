import { beforeEach, describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  EnvSecretVaultGuardService,
  OptimisticLockError,
  VaultNotFoundError,
} from "./env_secret_vault_guard_service";

describe("EnvSecretVaultGuardService (R36-F52)", () => {
  let service: EnvSecretVaultGuardService;
  let tick: number;

  beforeEach(() => {
    tick = 1_700_000_000_000;
    const db = createProdSqliteDb(":memory:");
    service = new EnvSecretVaultGuardService(db, () => {
      tick += 10;
      return tick;
    });
  });

  it("supports full CRUD lifecycle (create, get, list, update, softDelete)", () => {
    const created = service.createVault({
      tenantId: "tenant-a",
      actorId: "user-1",
      idempotencyKey: "idem-crud-1",
      input: {
        name: "Primary App Vault",
      },
    });

    expect(created.deduplicated).toBe(false);
    expect(created.record.status).toBe("active");
    expect(created.record.payload.keychainBackend).toBe("os-keychain");
    expect(created.record.payload.blockOnLeakedSecrets).toBe(true);
    expect(created.record.payload.requiredEnvKeys).toEqual([
      "DATABASE_URL",
      "SESSION_SECRET",
    ]);

    const fetched = service.getVault("tenant-a", created.record.id);
    expect(fetched.id).toBe(created.record.id);

    const listed = service.listVaults("tenant-a");
    expect(listed).toHaveLength(1);

    const updated = service.updateVault({
      tenantId: "tenant-a",
      actorId: "user-1",
      vaultId: created.record.id,
      input: {
        name: "Updated App Vault",
        status: "paused",
        requiredEnvKeys: [
          "DATABASE_URL",
          "SESSION_SECRET",
          "STRIPE_SECRET_KEY",
        ],
        expectedVersion: created.record.version,
      },
    });

    expect(updated.version).toBe(created.record.version + 1);
    expect(updated.status).toBe("paused");
    expect(updated.payload.name).toBe("Updated App Vault");
    expect(updated.payload.requiredEnvKeys).toContain("STRIPE_SECRET_KEY");

    const deleted = service.softDeleteVault({
      tenantId: "tenant-a",
      actorId: "user-1",
      vaultId: created.record.id,
    });
    expect(deleted).toEqual({ deleted: true, id: created.record.id });
    expect(service.listVaults("tenant-a")).toHaveLength(0);
    expect(() => service.getVault("tenant-a", created.record.id)).toThrow(
      VaultNotFoundError,
    );
  });

  it("enforces strict tenant isolation across vaults and scans", () => {
    const vaultA = service.createVault({
      tenantId: "tenant-a",
      actorId: "user-a",
      idempotencyKey: "idem-iso-a",
      input: { name: "Tenant A Vault" },
    }).record;

    service.scanBundle({
      tenantId: "tenant-a",
      actorId: "user-a",
      input: {
        vaultId: vaultA.id,
        files: [
          { path: "src/App.tsx", content: "export const App = () => null;" },
        ],
        envVars: { DATABASE_URL: "postgres://db", SESSION_SECRET: "secret" },
      },
    });

    expect(service.listVaults("tenant-b")).toHaveLength(0);
    expect(() => service.getVault("tenant-b", vaultA.id)).toThrow(
      VaultNotFoundError,
    );
    expect(() =>
      service.updateVault({
        tenantId: "tenant-b",
        actorId: "user-b",
        vaultId: vaultA.id,
        input: { name: "Hijack", expectedVersion: vaultA.version },
      }),
    ).toThrow(VaultNotFoundError);
    expect(() =>
      service.softDeleteVault({
        tenantId: "tenant-b",
        actorId: "user-b",
        vaultId: vaultA.id,
      }),
    ).toThrow(VaultNotFoundError);
    expect(() => service.listScans("tenant-b", vaultA.id)).toThrow(
      VaultNotFoundError,
    );
  });

  it("replays idempotent create requests without creating duplicates", () => {
    const first = service.createVault({
      tenantId: "tenant-a",
      actorId: "user-1",
      idempotencyKey: "idem-replay-1",
      input: { name: "Replay Vault" },
    });
    const second = service.createVault({
      tenantId: "tenant-a",
      actorId: "user-1",
      idempotencyKey: "idem-replay-1",
      input: { name: "Replay Vault" },
    });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(service.listVaults("tenant-a")).toHaveLength(1);
  });

  it("throws OptimisticLockError on stale version update", () => {
    const vault = service.createVault({
      tenantId: "tenant-a",
      actorId: "user-1",
      idempotencyKey: "idem-lock-1",
      input: { name: "Versioned Vault" },
    }).record;

    service.updateVault({
      tenantId: "tenant-a",
      actorId: "user-1",
      vaultId: vault.id,
      input: { name: "V2 Vault", expectedVersion: vault.version },
    });

    expect(() =>
      service.updateVault({
        tenantId: "tenant-a",
        actorId: "user-1",
        vaultId: vault.id,
        input: { name: "Stale Write", expectedVersion: vault.version },
      }),
    ).toThrow(OptimisticLockError);
  });

  it("blocks bundle when hardcoded sk_live_ secret is found in JSX", () => {
    const vault = service.createVault({
      tenantId: "tenant-a",
      actorId: "user-1",
      idempotencyKey: "idem-leak-stripe",
      input: { name: "Strict Vault", blockOnLeakedSecrets: true },
    }).record;

    const result = service.scanBundle({
      tenantId: "tenant-a",
      actorId: "user-1",
      input: {
        vaultId: vault.id,
        files: [
          {
            path: "src/Checkout.tsx",
            content: [
              "export function Checkout() {",
              `  const key = "sk_live_51ExampleFakeKeyValue";`,
              "  return <div>{key}</div>;",
              "}",
            ].join("\n"),
          },
        ],
        envVars: {
          DATABASE_URL: "postgres://localhost/app",
          SESSION_SECRET: "super-long-session-secret",
        },
      },
    });

    expect(result.blocked).toBe(true);
    expect(result.scan.blocked).toBe(1);
    expect(result.leaks).toHaveLength(1);
    expect(result.leaks[0]).toMatchObject({
      path: "src/Checkout.tsx",
      pattern: "sk_live_",
      line: 2,
    });
    expect(result.scanSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(service.listScans("tenant-a", vault.id)).toHaveLength(1);
  });

  it("blocks bundle when hardcoded ghp_ or AIza secrets are found in JSX", () => {
    const vault = service.createVault({
      tenantId: "tenant-a",
      actorId: "user-1",
      idempotencyKey: "idem-leak-gh-google",
      input: { name: "Strict Vault 2", blockOnLeakedSecrets: true },
    }).record;

    const result = service.scanBundle({
      tenantId: "tenant-a",
      actorId: "user-1",
      input: {
        vaultId: vault.id,
        files: [
          {
            path: "src/Integrations.tsx",
            content: [
              `const gh = "ghp_1234567890abcdef";`,
              `const gapi = "AIzaSyFakeKeyExample12345";`,
            ].join("\n"),
          },
        ],
        envVars: {
          DATABASE_URL: "postgres://localhost/app",
          SESSION_SECRET: "super-long-session-secret",
        },
      },
    });

    expect(result.blocked).toBe(true);
    expect(result.scan.blocked).toBe(1);
    expect(result.leaks.map((l) => l.pattern)).toEqual(["ghp_", "AIza"]);
  });

  it("generates Zod .env schema snippet for missing required env keys without blocking clean code", () => {
    const vault = service.createVault({
      tenantId: "tenant-a",
      actorId: "user-1",
      idempotencyKey: "idem-missing-env",
      input: {
        name: "Env Sync Vault",
        requiredEnvKeys: ["DATABASE_URL", "SESSION_SECRET", "RESEND_API_KEY"],
      },
    }).record;

    const result = service.scanBundle({
      tenantId: "tenant-a",
      actorId: "user-1",
      input: {
        vaultId: vault.id,
        files: [
          {
            path: "src/config.ts",
            content: "export const dbUrl = process.env.DATABASE_URL;",
          },
        ],
        envVars: {
          DATABASE_URL: "postgres://localhost/app",
          SESSION_SECRET: "   ",
        },
      },
    });

    expect(result.blocked).toBe(false);
    expect(result.scan.blocked).toBe(0);
    expect(result.leaks).toHaveLength(0);
    expect(result.missingEnvKeys).toEqual(["SESSION_SECRET", "RESEND_API_KEY"]);
    expect(result.zodEnvSchemaSnippet).toContain(
      `"SESSION_SECRET": z.string().min(1)`,
    );
    expect(result.zodEnvSchemaSnippet).toContain(
      `"RESEND_API_KEY": z.string().min(1)`,
    );
  });

  it("performs real AES-256-GCM encrypt/decrypt roundtrip scoped to tenant", () => {
    const vaultA = service.createVault({
      tenantId: "tenant-a",
      actorId: "user-a",
      idempotencyKey: "idem-crypto-a",
      input: { name: "Crypto Vault A", keychainBackend: "encrypted-sqlite" },
    }).record;
    const vaultB = service.createVault({
      tenantId: "tenant-b",
      actorId: "user-b",
      idempotencyKey: "idem-crypto-b",
      input: { name: "Crypto Vault B", keychainBackend: "encrypted-sqlite" },
    }).record;

    const secretValue = "postgres://admin:s3cr3t@db.internal:5432/prod";
    const encrypted = service.encryptSecret({
      tenantId: "tenant-a",
      actorId: "user-a",
      input: {
        vaultId: vaultA.id,
        keyName: "DATABASE_URL",
        plaintextValue: secretValue,
      },
    });

    expect(encrypted.keyName).toBe("DATABASE_URL");
    expect(JSON.stringify(encrypted.envelope)).not.toContain(secretValue);

    const decrypted = service.decryptSecret({
      tenantId: "tenant-a",
      actorId: "user-a",
      vaultId: vaultA.id,
      keyName: "DATABASE_URL",
      envelope: encrypted.envelope,
    });
    expect(decrypted.plaintextValue).toBe(secretValue);

    expect(() =>
      service.decryptSecret({
        tenantId: "tenant-b",
        actorId: "user-b",
        vaultId: vaultB.id,
        keyName: "DATABASE_URL",
        envelope: encrypted.envelope,
      }),
    ).toThrow();
  });

  it("returns 404 VaultNotFoundError for missing vaults across operations", () => {
    expect(() => service.getVault("tenant-a", "missing-id")).toThrow(
      VaultNotFoundError,
    );
    expect(() =>
      service.updateVault({
        tenantId: "tenant-a",
        actorId: "user-1",
        vaultId: "missing-id",
        input: { name: "Nope", expectedVersion: 1 },
      }),
    ).toThrow(VaultNotFoundError);
    expect(() =>
      service.softDeleteVault({
        tenantId: "tenant-a",
        actorId: "user-1",
        vaultId: "missing-id",
      }),
    ).toThrow(VaultNotFoundError);
    expect(() =>
      service.scanBundle({
        tenantId: "tenant-a",
        actorId: "user-1",
        input: {
          vaultId: "missing-id",
          files: [{ path: "src/a.ts", content: "const x = 1;" }],
        },
      }),
    ).toThrow(VaultNotFoundError);
    expect(() => service.listScans("tenant-a", "missing-id")).toThrow(
      VaultNotFoundError,
    );
    expect(() =>
      service.encryptSecret({
        tenantId: "tenant-a",
        actorId: "user-1",
        input: {
          vaultId: "missing-id",
          keyName: "TOKEN",
          plaintextValue: "abc",
        },
      }),
    ).toThrow(VaultNotFoundError);
  });
});
