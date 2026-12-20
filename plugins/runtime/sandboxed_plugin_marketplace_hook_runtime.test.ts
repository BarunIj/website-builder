import crypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  CapabilityDeniedError,
  ManifestSignatureError,
  signPluginManifest,
  verifyPluginManifest,
} from "./sandboxed_plugin_marketplace_hook_runtime_adapter";
import { F32_CLOUD_EVENT_TYPE } from "./sandboxed_plugin_marketplace_hook_runtime_schema";
import { R36SandboxedPluginRuntimeService } from "./sandboxed_plugin_marketplace_hook_runtime_service";

const TEST_SECRET = "test-f32-manifest-hmac-secret-key-0123456789";

describe("R36-F32 Sandboxed Plugin & Marketplace Hook Runtime", () => {
  let db: ProdDb;
  let service: R36SandboxedPluginRuntimeService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new R36SandboxedPluginRuntimeService({
      db,
      manifestSecret: TEST_SECRET,
    });
  });

  it("supports full CRUD lifecycle (install, get, list, update, softDelete)", () => {
    const installed = service.installPlugin("tenant-a", "actor-1", "idem-1", {
      pluginSlug: "seo-meta-injector",
      version: "1.0.0",
      capabilities: ["dom:read", "hooks:before_build"],
      codeSource:
        "return { injected: true, hook: hookName, title: context.title };",
      maxExecMs: 25,
    });

    expect(installed.deduplicated).toBe(false);
    expect(installed.row.tenantId).toBe("tenant-a");
    expect(installed.row.status).toBe("active");
    expect(installed.row.version).toBe(1);
    expect(installed.event.type).toBe(F32_CLOUD_EVENT_TYPE);

    const fetched = service.getPlugin("tenant-a", installed.row.id);
    expect(fetched?.id).toBe(installed.row.id);

    const list = service.listPlugins("tenant-a");
    expect(list).toHaveLength(1);

    const updated = service.updatePlugin(
      "tenant-a",
      "actor-1",
      installed.row.id,
      {
        expectedVersion: 1,
        status: "paused",
        capabilities: ["dom:read", "tokens:read", "hooks:before_build"],
      },
    );
    expect(updated.row.status).toBe("paused");
    expect(updated.row.version).toBe(2);

    const deleted = service.softDeletePlugin(
      "tenant-a",
      "actor-1",
      installed.row.id,
    );
    expect(deleted.deleted).toBe(true);
    expect(service.getPlugin("tenant-a", installed.row.id)).toBeNull();
    expect(service.listPlugins("tenant-a")).toHaveLength(0);
  });

  it("deduplicates repeated installs with the same tenant and idempotencyKey", () => {
    const input = {
      pluginSlug: "token-auditor",
      version: "2.1.0",
      capabilities: ["tokens:read"] as const,
      codeSource: "return { ok: true };",
    };

    const first = service.installPlugin("tenant-a", "actor-1", "idem-dup", {
      ...input,
      capabilities: [...input.capabilities],
    });
    const second = service.installPlugin("tenant-a", "actor-1", "idem-dup", {
      ...input,
      capabilities: [...input.capabilities],
    });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.row.id).toBe(first.row.id);
    expect(service.listPlugins("tenant-a")).toHaveLength(1);
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const installed = service.installPlugin("tenant-a", "actor-1", "idem-ol", {
      pluginSlug: "lock-test",
      version: "1.0.0",
      capabilities: ["dom:read"],
      codeSource: "return { ok: true };",
    });

    service.updatePlugin("tenant-a", "actor-1", installed.row.id, {
      expectedVersion: 1,
      status: "paused",
    });

    expect(() =>
      service.updatePlugin("tenant-a", "actor-1", installed.row.id, {
        expectedVersion: 1,
        status: "archived",
      }),
    ).toThrowError(OptimisticLockError);
  });

  it("verifies HMAC-SHA256 manifest signatures and rejects tampered manifests", () => {
    const manifest = {
      pluginSlug: "signed-plugin",
      version: "1.2.3",
      capabilities: ["tokens:read", "hooks:before_build"] as const,
      codeSource: "return { verified: true };",
    };
    const validSig = signPluginManifest(manifest, TEST_SECRET);
    expect(verifyPluginManifest(manifest, validSig, TEST_SECRET)).toBe(true);
    expect(
      verifyPluginManifest(
        { ...manifest, version: "9.9.9" },
        validSig,
        TEST_SECRET,
      ),
    ).toBe(false);

    const installed = service.installPlugin("tenant-a", "actor-1", "idem-sig", {
      pluginSlug: manifest.pluginSlug,
      version: manifest.version,
      capabilities: [...manifest.capabilities],
      codeSource: manifest.codeSource,
      manifestSignatureHex: validSig,
    });
    expect(installed.deduplicated).toBe(false);

    const badSig = "a".repeat(64);
    expect(() =>
      service.installPlugin("tenant-a", "actor-1", "idem-bad-sig", {
        pluginSlug: manifest.pluginSlug,
        version: manifest.version,
        capabilities: [...manifest.capabilities],
        codeSource: manifest.codeSource,
        manifestSignatureHex: badSig,
      }),
    ).toThrowError(ManifestSignatureError);
  });

  it("enforces capabilities and throws CapabilityDeniedError while recording denied invocation", () => {
    const installed = service.installPlugin("tenant-a", "actor-1", "idem-cap", {
      pluginSlug: "readonly-dom",
      version: "1.0.0",
      capabilities: ["dom:read"],
      codeSource: "return { ok: true };",
    });

    expect(() =>
      service.executeHook("tenant-a", "actor-1", {
        pluginId: installed.row.id,
        hookName: "after_deploy",
        requiredCapability: "hooks:after_deploy",
        context: {},
      }),
    ).toThrowError(CapabilityDeniedError);

    const invocations = service.listInvocations("tenant-a", installed.row.id);
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.status).toBe("denied");
    expect(invocations[0]?.capabilityUsed).toBe("hooks:after_deploy");
  });

  it("blocks process, require, and fs inside the node:vm sandbox", () => {
    const installed = service.installPlugin("tenant-a", "actor-1", "idem-vm", {
      pluginSlug: "sandbox-probe",
      version: "1.0.0",
      capabilities: ["hooks:before_build"],
      codeSource: `
        return {
          hasProcess: typeof process,
          hasRequire: typeof require,
          hasFs: typeof fs,
          hasBuffer: typeof Buffer,
          hasGlobal: typeof global,
          hasGlobalThis: typeof globalThis,
        };
      `,
    });

    const executed = service.executeHook("tenant-a", "actor-1", {
      pluginId: installed.row.id,
      hookName: "before_build",
      requiredCapability: "hooks:before_build",
      context: { buildId: "b-1" },
    });

    expect(executed.result).toEqual({
      hasProcess: "undefined",
      hasRequire: "undefined",
      hasFs: "undefined",
      hasBuffer: "undefined",
      hasGlobal: "undefined",
      hasGlobalThis: "undefined",
    });
  });

  it("enforces maxExecMs timeout against runaway scripts", () => {
    const installed = service.installPlugin("tenant-a", "actor-1", "idem-to", {
      pluginSlug: "infinite-loop",
      version: "1.0.0",
      capabilities: ["hooks:before_build"],
      codeSource: "while (true) {}",
      maxExecMs: 10,
    });

    expect(() =>
      service.executeHook("tenant-a", "actor-1", {
        pluginId: installed.row.id,
        hookName: "before_build",
        requiredCapability: "hooks:before_build",
        context: {},
      }),
    ).toThrow(/timed out/i);
  });

  it("persists immutable invocation ledger entries with real SHA-256 digests", () => {
    const installed = service.installPlugin("tenant-a", "actor-1", "idem-inv", {
      pluginSlug: "theme-enhancer",
      version: "1.0.0",
      capabilities: ["tokens:read"],
      codeSource: "return { color: context.primary, hook: hookName };",
    });

    const executed = service.executeHook("tenant-a", "actor-1", {
      pluginId: installed.row.id,
      hookName: "tokens.transform",
      requiredCapability: "tokens:read",
      context: { primary: "#112233" },
    });

    const expectedSha = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({ color: "#112233", hook: "tokens.transform" }),
        "utf8",
      )
      .digest("hex");

    expect(executed.outputSha256).toBe(expectedSha);
    expect(executed.invocation.outputSha256).toBe(expectedSha);
    expect(executed.invocation.status).toBe("ok");
    expect(executed.durationMs).toBeGreaterThanOrEqual(0);

    const history = service.listInvocations("tenant-a", installed.row.id);
    expect(history).toHaveLength(1);
    expect(history[0]?.id).toBe(executed.invocation.id);
    expect(history[0]?.hookName).toBe("tokens.transform");
  });

  it("enforces strict cross-tenant isolation across CRUD and invocations", () => {
    const installed = service.installPlugin("tenant-a", "actor-a", "idem-iso", {
      pluginSlug: "private-plugin",
      version: "1.0.0",
      capabilities: ["dom:read"],
      codeSource: "return { secret: 42 };",
    });

    service.executeHook("tenant-a", "actor-a", {
      pluginId: installed.row.id,
      hookName: "dom.scan",
      requiredCapability: "dom:read",
      context: {},
    });

    expect(service.getPlugin("tenant-b", installed.row.id)).toBeNull();
    expect(service.listPlugins("tenant-b")).toHaveLength(0);
    expect(
      service.softDeletePlugin("tenant-b", "actor-b", installed.row.id).deleted,
    ).toBe(false);
    expect(() =>
      service.updatePlugin("tenant-b", "actor-b", installed.row.id, {
        expectedVersion: 1,
        status: "paused",
      }),
    ).toThrow(/not found/i);
    expect(() =>
      service.executeHook("tenant-b", "actor-b", {
        pluginId: installed.row.id,
        hookName: "dom.scan",
        requiredCapability: "dom:read",
        context: {},
      }),
    ).toThrow(/not found/i);
    expect(service.listInvocations("tenant-b", installed.row.id)).toHaveLength(
      0,
    );
  });
});
