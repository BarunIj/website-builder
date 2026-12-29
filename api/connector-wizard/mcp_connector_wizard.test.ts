import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
} from "../../src/server/prod/db_repositories";
import {
  McpConnectorWizardService,
  WizardNotFoundError,
} from "./mcp_connector_wizard_service";

function makeService() {
  const db = createProdSqliteDb(":memory:");
  let tick = 1_700_000_000_000;
  const service = new McpConnectorWizardService(db, () => tick++);
  return service;
}

describe("McpConnectorWizardService (R36-F53)", () => {
  it("supports full CRUD lifecycle for connector wizards", () => {
    const service = makeService();
    const ctx = { tenantId: "tenant-a", actorId: "user-1" };

    const { record: created, deduplicated } = service.createWizard(ctx, {
      name: "CRM Sync Wizard",
      defaultProvider: "crm",
      autoWrapServerProxyOnCors: true,
      hookSloMs: 60_000,
    });

    expect(deduplicated).toBe(false);
    expect(created.status).toBe("active");
    expect(created.version).toBe(1);
    expect(created.payload.defaultProvider).toBe("crm");

    const fetched = service.getWizard(ctx, created.id);
    expect(fetched.id).toBe(created.id);
    expect(fetched.payload.name).toBe("CRM Sync Wizard");

    const listed = service.listWizards(ctx);
    expect(listed).toHaveLength(1);

    const updated = service.updateWizard(ctx, created.id, {
      name: "CRM Sync Wizard v2",
      status: "paused",
      expectedVersion: 1,
    });
    expect(updated.version).toBe(2);
    expect(updated.status).toBe("paused");
    expect(updated.payload.name).toBe("CRM Sync Wizard v2");

    expect(service.softDeleteWizard(ctx, created.id)).toBe(true);
    expect(service.listWizards(ctx)).toHaveLength(0);
    expect(() => service.getWizard(ctx, created.id)).toThrow(
      WizardNotFoundError,
    );
  });

  it("enforces strict tenant isolation across reads, updates, deletes, and hooks", () => {
    const service = makeService();
    const tenantA = { tenantId: "tenant-a", actorId: "alice" };
    const tenantB = { tenantId: "tenant-b", actorId: "bob" };

    const { record } = service.createWizard(tenantA, {
      name: "Postgres Connector",
      defaultProvider: "postgres",
      autoWrapServerProxyOnCors: true,
      hookSloMs: 60_000,
    });

    expect(service.listWizards(tenantB)).toHaveLength(0);
    expect(() => service.getWizard(tenantB, record.id)).toThrow(
      WizardNotFoundError,
    );
    expect(() =>
      service.updateWizard(tenantB, record.id, {
        name: "Hijack",
        expectedVersion: 1,
      }),
    ).toThrow(WizardNotFoundError);
    expect(() => service.softDeleteWizard(tenantB, record.id)).toThrow(
      WizardNotFoundError,
    );
    expect(() =>
      service.generateConnector(tenantB, {
        wizardId: record.id,
        provider: "postgres",
        baseUrl: "https://db.example.com",
        operations: [{ name: "listUsers", method: "GET", path: "/users" }],
        corsBlocked: false,
      }),
    ).toThrow(WizardNotFoundError);
    expect(() => service.listHooks(tenantB, record.id)).toThrow(
      WizardNotFoundError,
    );
  });

  it("replays idempotent wizard creation requests without duplicating rows", () => {
    const service = makeService();
    const ctx = {
      tenantId: "tenant-idem",
      actorId: "user-idem",
      idempotencyKey: "wizard-create-key-1",
    };

    const first = service.createWizard(ctx, {
      name: "Resend Mailer",
      defaultProvider: "resend",
      autoWrapServerProxyOnCors: true,
      hookSloMs: 60_000,
    });
    const second = service.createWizard(ctx, {
      name: "Resend Mailer",
      defaultProvider: "resend",
      autoWrapServerProxyOnCors: true,
      hookSloMs: 60_000,
    });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(service.listWizards(ctx)).toHaveLength(1);
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const service = makeService();
    const ctx = { tenantId: "tenant-lock", actorId: "user-lock" };

    const { record } = service.createWizard(ctx, {
      name: "OpenAPI Wizard",
      defaultProvider: "openapi",
      autoWrapServerProxyOnCors: true,
      hookSloMs: 60_000,
    });

    service.updateWizard(ctx, record.id, {
      name: "Updated Once",
      expectedVersion: 1,
    });

    expect(() =>
      service.updateWizard(ctx, record.id, {
        name: "Stale Update",
        expectedVersion: 1,
      }),
    ).toThrow(OptimisticLockError);
  });

  it("generates deterministic typed TS SDK and MCP tool JSON schemas within <60s SLO", () => {
    const service = makeService();
    const ctx = { tenantId: "tenant-gen", actorId: "user-gen" };

    const { record } = service.createWizard(ctx, {
      name: "Resend Hook Wizard",
      defaultProvider: "resend",
      autoWrapServerProxyOnCors: true,
      hookSloMs: 60_000,
    });

    const input = {
      wizardId: record.id,
      provider: "resend" as const,
      baseUrl: "https://api.resend.com",
      operations: [
        { name: "sendEmail", method: "POST" as const, path: "/emails" },
        { name: "listDomains", method: "GET" as const, path: "/domains" },
      ],
      corsBlocked: false,
    };

    const run1 = service.generateConnector(ctx, input);
    const run2 = service.generateConnector(ctx, input);

    expect(run1.sloMet).toBe(true);
    expect(run1.latencyMs).toBeLessThan(60_000);
    expect(run1.proxyWrapped).toBe(false);
    expect(run1.proxyRouteCode).toBeNull();
    expect(run1.sdkCode).toContain("export class ResendConnectorClient");
    expect(run1.sdkCode).toContain("async sendEmail(");
    expect(run1.sdkCode).toContain("async listDomains(");
    expect(run1.mcpTools).toHaveLength(2);
    expect(run1.mcpTools[0].name).toBe("resend_listDomains");
    expect(run1.mcpTools[1].name).toBe("resend_sendEmail");
    expect(run1.hook.hookSha256).toBe(run2.hook.hookSha256);
    expect(run1.hook.proxyWrapped).toBe(0);

    const hooks = service.listHooks(ctx, record.id);
    expect(hooks).toHaveLength(2);
  });

  it("auto-wraps generated client with a server-route proxy when corsBlocked is true", () => {
    const service = makeService();
    const ctx = { tenantId: "tenant-cors", actorId: "user-cors" };

    const { record } = service.createWizard(ctx, {
      name: "CORS CRM Wizard",
      defaultProvider: "crm",
      autoWrapServerProxyOnCors: true,
      hookSloMs: 60_000,
    });

    const result = service.generateConnector(ctx, {
      wizardId: record.id,
      provider: "crm",
      baseUrl: "https://crm.internal.example.com",
      operations: [{ name: "getDeal", method: "GET", path: "/deals/latest" }],
      corsBlocked: true,
    });

    expect(result.proxyWrapped).toBe(true);
    expect(result.hook.proxyWrapped).toBe(1);
    expect(result.sdkCode).toContain(`/api/connector-proxy/${record.id}`);
    expect(result.proxyRouteCode).toContain("handleConnectorProxy");
    expect(result.proxyRouteCode).toContain("https://crm.internal.example.com");
    expect(result.mcpTools[0].annotations.proxyWrapped).toBe(true);
  });

  it("hashes scopedDevToken with SHA-256 and never leaks plaintext token", () => {
    const service = makeService();
    const ctx = { tenantId: "tenant-sec", actorId: "user-sec" };
    const secretToken = "dev_tok_super_secret_987654321";
    const expectedHash = crypto
      .createHash("sha256")
      .update(secretToken)
      .digest("hex");

    const { record } = service.createWizard(ctx, {
      name: "Secret Token Wizard",
      defaultProvider: "openapi",
      autoWrapServerProxyOnCors: true,
      hookSloMs: 60_000,
    });

    const result = service.generateConnector(ctx, {
      wizardId: record.id,
      provider: "openapi",
      baseUrl: "https://api.example.com",
      operations: [{ name: "getStatus", method: "GET", path: "/status" }],
      corsBlocked: false,
      scopedDevToken: secretToken,
    });

    expect(result.scopedTokenSha256).toBe(expectedHash);
    expect(result.sdkCode).toContain(expectedHash);
    expect(result.sdkCode).not.toContain(secretToken);
    expect(JSON.stringify(result)).not.toContain(secretToken);
    expect(JSON.stringify(service.listHooks(ctx, record.id))).not.toContain(
      secretToken,
    );
  });

  it("throws WizardNotFoundError for missing wizard IDs across operations", () => {
    const service = makeService();
    const ctx = { tenantId: "tenant-404", actorId: "user-404" };
    const missingId = "non-existent-wizard-id";

    expect(() => service.getWizard(ctx, missingId)).toThrow(
      WizardNotFoundError,
    );
    expect(() =>
      service.updateWizard(ctx, missingId, {
        name: "Missing",
        expectedVersion: 1,
      }),
    ).toThrow(WizardNotFoundError);
    expect(() => service.softDeleteWizard(ctx, missingId)).toThrow(
      WizardNotFoundError,
    );
    expect(() =>
      service.generateConnector(ctx, {
        wizardId: missingId,
        provider: "openapi",
        baseUrl: "https://api.example.com",
        operations: [{ name: "ping", method: "GET", path: "/ping" }],
        corsBlocked: false,
      }),
    ).toThrow(WizardNotFoundError);
    expect(() => service.listHooks(ctx, missingId)).toThrow(
      WizardNotFoundError,
    );
  });
});
