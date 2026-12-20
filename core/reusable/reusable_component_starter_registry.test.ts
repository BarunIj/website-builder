import { describe, expect, it } from "vitest";
import * as schema from "../../src/db/prod_schema";
import {
  createProdSqliteDb,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
} from "../../src/server/prod/db_repositories";
import {
  executeInIsolate,
  isSandboxPolicyViolationError,
  translateAbiV1ToV2,
  translateAbiV2ToV1,
} from "./reusable_component_starter_registry_adapter";
import type {
  AbiV1ComponentNode,
  AbiV2ComponentNode,
} from "./reusable_component_starter_registry_schema";
import { ReusableComponentStarterRegistryService } from "./reusable_component_starter_registry_service";

function createTestHarness() {
  const db = createProdSqliteDb(":memory:");
  const repo = new DrizzleFeatureStateRepository(
    db,
    schema.websiteBuilderCoreF08StateF08,
  );
  const usageLedger = new DrizzleUsageLedgerRepository(db);
  const service = new ReusableComponentStarterRegistryService(
    repo,
    usageLedger,
  );
  return { db, repo, usageLedger, service };
}

describe("R36-F08 Reusable Component & Starter Registry — 100% Production Depth", () => {
  it("executes onInit, onRender, and onDispose lifecycle hooks in a real VM isolate with capability-gated host APIs", () => {
    const { service, usageLedger } = createTestHarness();

    const bundleSource = `
      let tokenColor = "";
      function onInit(ctx) {
        tokenColor = ctx.host.readTokens("color-primary");
        ctx.host.syncState({ initialized: true, title: ctx.props.title });
      }
      function onRender(ctx) {
        const state = ctx.host.syncState();
        return {
          tag: "section",
          attrs: { className: "hero-card", color: tokenColor, initialized: state.initialized },
          children: [ctx.props.title],
        };
      }
      function onDispose(ctx) {
        ctx.host.syncState({ disposed: true });
      }
    `;

    const created = service.create({
      tenantId: "tenant-alpha",
      actorId: "actor-1",
      idempotencyKey: "idem-lifecycle-1",
      input: {
        packageName: "@atelier/hero-card",
        semver: "1.2.0",
        abiVersion: "v1",
        capabilities: ["design-tokens", "state-sync"],
        cpuQuotaMs: 250,
        memoryQuotaMb: 64,
        bundleSource,
      },
    });

    const result = service.executePlugin({
      tenantId: "tenant-alpha",
      actorId: "actor-1",
      id: created.row.id,
      props: { title: "Launch Faster" },
    });

    expect(result).not.toBeNull();
    expect(result!.crashed).toBe(false);
    expect(result!.crashReason).toBeUndefined();
    expect(result!.lifecycleTrace).toEqual(["onInit", "onRender", "onDispose"]);
    expect(result!.output).toEqual({
      tag: "section",
      attrs: {
        className: "hero-card",
        color: "#0f172a",
        initialized: true,
      },
      children: ["Launch Faster"],
    });

    const ledgerEntries = usageLedger.listByTenant("tenant-alpha", "R36-F08");
    expect(
      ledgerEntries.some(
        (entry) =>
          entry.operation === "executePlugin" && entry.statusCode === 200,
      ),
    ).toBe(true);

    // Cross-tenant isolation check
    const crossTenant = service.executePlugin({
      tenantId: "tenant-beta",
      actorId: "actor-2",
      id: created.row.id,
    });
    expect(crossTenant).toBeNull();
  });

  it("terminates infinite loops (while (true) {}) cleanly within cpuQuotaMs with zero host crash", () => {
    const { service } = createTestHarness();

    const created = service.create({
      tenantId: "tenant-loop",
      actorId: "actor-loop",
      idempotencyKey: "idem-infinite-loop",
      input: {
        packageName: "@atelier/infinite-loop",
        semver: "1.0.0",
        abiVersion: "v1",
        capabilities: ["dom-read"],
        cpuQuotaMs: 40,
        memoryQuotaMb: 32,
        bundleSource: `
          function onRender() {
            while (true) {}
          }
        `,
      },
    });

    const startedAt = Date.now();
    const result = service.executePlugin({
      tenantId: "tenant-loop",
      actorId: "actor-loop",
      id: created.row.id,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result).not.toBeNull();
    expect(result!.crashed).toBe(true);
    expect(result!.output).toBeNull();
    expect(result!.crashReason).toMatch(/timed out/i);
    expect(elapsedMs).toBeLessThan(1000);
  });

  it("isolates thrown plugin errors cleanly without crashing the host", () => {
    const result = executeInIsolate({
      bundleSource: `
        function onInit() {
          // ok
        }
        function onRender() {
          throw new Error("plugin render explosion");
        }
      `,
      capabilities: ["dom-read"],
      cpuQuotaMs: 100,
    });

    expect(result.crashed).toBe(true);
    expect(result.output).toBeNull();
    expect(result.crashReason).toContain("plugin render explosion");
    expect(result.lifecycleTrace).toEqual(["onInit", "onRender"]);
  });

  it("blocks ungranted host capabilities and removes host globals inside the isolate", () => {
    const blockedCapability = executeInIsolate({
      bundleSource: `
        function onRender(ctx) {
          return ctx.host.scopedStorage.get("secret-token");
        }
      `,
      capabilities: ["design-tokens"],
      cpuQuotaMs: 100,
    });

    expect(blockedCapability.crashed).toBe(true);
    expect(blockedCapability.crashReason).toBeTruthy();

    const hostGlobalsProbe = executeInIsolate({
      bundleSource: `
        function onRender(ctx) {
          return {
            hasProcess: typeof process !== "undefined",
            hasRequire: typeof require !== "undefined",
            hasGlobalThis: typeof globalThis !== "undefined",
            hasBuffer: typeof Buffer !== "undefined",
            hasFunction: typeof Function !== "undefined",
            hasReadDom: "readDom" in ctx.host,
            hasReadTokens: "readTokens" in ctx.host,
            hasSyncState: "syncState" in ctx.host,
            hasScopedStorage: "scopedStorage" in ctx.host,
          };
        }
      `,
      capabilities: ["design-tokens"],
      cpuQuotaMs: 100,
    });

    expect(hostGlobalsProbe.crashed).toBe(false);
    expect(hostGlobalsProbe.output).toEqual({
      hasProcess: false,
      hasRequire: false,
      hasGlobalThis: false,
      hasBuffer: false,
      hasFunction: false,
      hasReadDom: false,
      hasReadTokens: true,
      hasSyncState: false,
      hasScopedStorage: false,
    });
  });

  it("performs deterministic bidirectional ABI v1 <-> v2 lens roundtrips with SHA-256 verification", () => {
    const v1Node: AbiV1ComponentNode = {
      tag: "article",
      attrs: { id: "card-1", variant: "elevated" },
      children: [
        {
          tag: "h2",
          attrs: { level: 2 },
          children: ["Hello World"],
        },
        "Plain text child",
      ],
    };

    const toV2 = translateAbiV1ToV2(v1Node);
    expect(toV2.sourceAbi).toBe("v1");
    expect(toV2.targetAbi).toBe("v2");
    expect(toV2.roundtripVerified).toBe(true);
    expect(toV2.sourceDigest).toBe(toV2.roundtripDigest);
    expect(toV2.translated).toEqual({
      nodeType: "article",
      properties: { id: "card-1", variant: "elevated" },
      slots: [
        {
          nodeType: "h2",
          properties: { level: 2 },
          slots: ["Hello World"],
          abi: "v2",
        },
        "Plain text child",
      ],
      abi: "v2",
    });

    const v2Node: AbiV2ComponentNode = toV2.translated;
    const backToV1 = translateAbiV2ToV1(v2Node);
    expect(backToV1.sourceAbi).toBe("v2");
    expect(backToV1.targetAbi).toBe("v1");
    expect(backToV1.roundtripVerified).toBe(true);
    expect(backToV1.sourceDigest).toBe(backToV1.roundtripDigest);
    expect(backToV1.translated).toEqual(v1Node);

    // End-to-end service ABI translation on executePlugin
    const { service } = createTestHarness();
    const created = service.create({
      tenantId: "tenant-abi",
      actorId: "actor-abi",
      idempotencyKey: "idem-abi-v1-to-v2",
      input: {
        packageName: "@atelier/abi-widget",
        semver: "2.0.0",
        abiVersion: "v1",
        capabilities: ["dom-read"],
        cpuQuotaMs: 150,
        memoryQuotaMb: 64,
        bundleSource: `
          function onRender(ctx) {
            return {
              tag: "button",
              attrs: { type: "button", label: ctx.props.label },
              children: ["Click"],
            };
          }
        `,
      },
    });

    const executed = service.executePlugin({
      tenantId: "tenant-abi",
      actorId: "actor-abi",
      id: created.row.id,
      props: { label: "Deploy" },
      targetAbi: "v2",
    });

    expect(executed).not.toBeNull();
    expect(executed!.crashed).toBe(false);
    expect(executed!.abiVersion).toBe("v2");
    expect(executed!.abiTranslation?.roundtripVerified).toBe(true);
    expect(executed!.translatedOutput).toEqual({
      nodeType: "button",
      properties: { type: "button", label: "Deploy" },
      slots: ["Click"],
      abi: "v2",
    });
  });

  it("enforces SANDBOX_POLICY_VIOLATION on child_process and process.exit", () => {
    const { service } = createTestHarness();

    let childProcessErr: unknown;
    try {
      service.create({
        tenantId: "tenant-sec",
        actorId: "actor-sec",
        idempotencyKey: "idem-sec-1",
        input: {
          packageName: "@atelier/bad-cp",
          semver: "1.0.0",
          abiVersion: "v1",
          capabilities: ["dom-read"],
          cpuQuotaMs: 100,
          memoryQuotaMb: 64,
          bundleSource: `const cp = require("child_process"); cp.execSync("id");`,
        },
      });
    } catch (err) {
      childProcessErr = err;
    }
    expect(isSandboxPolicyViolationError(childProcessErr)).toBe(true);

    let processExitErr: unknown;
    try {
      service.create({
        tenantId: "tenant-sec",
        actorId: "actor-sec",
        idempotencyKey: "idem-sec-2",
        input: {
          packageName: "@atelier/bad-exit",
          semver: "1.0.0",
          abiVersion: "v1",
          capabilities: ["dom-read"],
          cpuQuotaMs: 100,
          memoryQuotaMb: 64,
          bundleSource: `function onRender() { process.exit(1); }`,
        },
      });
    } catch (err) {
      processExitErr = err;
    }
    expect(isSandboxPolicyViolationError(processExitErr)).toBe(true);
  });

  it("meets the < 20ms cold-start SLA for VM isolate creation", () => {
    // Prime V8 vm module once, then assert steady-state cold start SLA
    executeInIsolate({
      bundleSource: `function onRender() { return { ok: true }; }`,
      capabilities: ["dom-read"],
      cpuQuotaMs: 100,
    });

    const result = executeInIsolate({
      bundleSource: `function onRender(ctx) { return { greeting: ctx.props.name }; }`,
      capabilities: ["dom-read"],
      cpuQuotaMs: 100,
      props: { name: "Atelier" },
    });

    expect(result.crashed).toBe(false);
    expect(result.coldStartMs).toBeLessThan(20);
    expect(result.output).toEqual({ greeting: "Atelier" });
  });

  it("preserves full backward compatibility for CRUD, optimistic locking, softDelete, and SSE streaming", () => {
    const { service } = createTestHarness();

    const first = service.create({
      tenantId: "tenant-compat",
      actorId: "actor-1",
      idempotencyKey: "idem-compat-1",
      input: {
        packageName: "@atelier/compat-card",
        semver: "1.0.0",
        abiVersion: "v1",
        capabilities: ["dom-read", "storage-scoped"],
        cpuQuotaMs: 200,
        memoryQuotaMb: 64,
        bundleSource: `function onRender() { return { tag: "div", attrs: {}, children: [] }; }`,
      },
    });
    expect(first.deduplicated).toBe(false);

    const dup = service.create({
      tenantId: "tenant-compat",
      actorId: "actor-1",
      idempotencyKey: "idem-compat-1",
      input: {
        packageName: "@atelier/compat-card",
        semver: "1.0.0",
        abiVersion: "v1",
        capabilities: ["dom-read", "storage-scoped"],
        cpuQuotaMs: 200,
        memoryQuotaMb: 64,
        bundleSource: `function onRender() { return { tag: "div", attrs: {}, children: [] }; }`,
      },
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.row.id).toBe(first.row.id);

    expect(service.list("tenant-compat")).toHaveLength(1);
    expect(service.getById("tenant-compat", first.row.id)?.id).toBe(
      first.row.id,
    );
    expect(service.findOwnerTenantById(first.row.id)).toBe("tenant-compat");

    const updated = service.update({
      tenantId: "tenant-compat",
      actorId: "actor-1",
      id: first.row.id,
      input: {
        expectedVersion: 1,
        cpuQuotaMs: 300,
        status: "deprecated",
      },
    });
    expect(updated?.version).toBe(2);
    expect(updated?.status).toBe("deprecated");

    const sse = service.streamSse("tenant-compat", first.row.id);
    expect(sse).toContain("reusable_registry.snapshot");

    expect(
      service.softDelete({
        tenantId: "tenant-compat",
        actorId: "actor-1",
        id: first.row.id,
      }),
    ).toBe(true);
    expect(service.getById("tenant-compat", first.row.id)).toBeNull();
  });
});
