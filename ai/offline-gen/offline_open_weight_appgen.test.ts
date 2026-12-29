import { describe, expect, it, beforeEach } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  AirGapPolicyError,
  buildCloudEvent,
  buildSchemaLockedPrompt,
  CircuitBreakerOpenError,
  enforceAirGapPolicy,
  sha256Hex,
  synthesizeDeterministicComponent,
  TenantCircuitBreaker,
} from "./offline_open_weight_appgen_adapter";
import {
  F43_ALIAS,
  F43_DEFAULT_SLA_MS,
  F43_FEATURE_ID,
  F43_ROUTE,
} from "./offline_open_weight_appgen_schema";
import {
  ConflictError,
  NotFoundError,
  OfflineOpenWeightAppgenService,
} from "./offline_open_weight_appgen_service";

describe("R36-F43 Offline-Capable Local Open-Weight App-Gen Mode", () => {
  let service: OfflineOpenWeightAppgenService;

  beforeEach(() => {
    const db = createProdSqliteDb(":memory:");
    service = new OfflineOpenWeightAppgenService({ db });
  });

  it("exports expected constants and CloudEvent v1.0 helper", () => {
    expect(F43_FEATURE_ID).toBe("R36-F43");
    expect(F43_ROUTE).toBe(
      "/api/v2/website_builder/offline-capable-local-open-weight-app-gen-mode",
    );
    expect(F43_ALIAS).toBe("/f43-offline-appgen");

    const ev = buildCloudEvent(
      "com.websitebuilder.f43.test.v1",
      { ok: true },
      { tenantId: "tenant-a", subject: "sub-1" },
    );
    expect(ev.specversion).toBe("1.0");
    expect(ev.type).toBe("com.websitebuilder.f43.test.v1");
    expect(ev.tenantid).toBe("tenant-a");
    expect(ev.subject).toBe("sub-1");
    expect(ev.id).toBeTruthy();
  });

  it("supports full CRUD lifecycle and soft delete", async () => {
    const created = await service.createProfile(
      "tenant-a",
      "user-1",
      "idem-1",
      {
        name: "Local vLLM Qwen 7B",
        backend: "vllm",
        endpointUrl: "http://127.0.0.1:8000/v1",
      },
    );

    expect(created.idempotentReplay).toBe(false);
    expect(created.profile.version).toBe(1);
    expect(created.profile.backend).toBe("vllm");
    expect(created.profile.allowNetworkEgress).toBe(false);

    const listed = await service.listProfiles("tenant-a");
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(created.profile.id);

    const fetched = await service.getProfile("tenant-a", created.profile.id);
    expect(fetched.name).toBe("Local vLLM Qwen 7B");

    const updated = await service.updateProfile(
      "tenant-a",
      "user-2",
      created.profile.id,
      {
        expectedVersion: 1,
        name: "Local MLX Qwen 7B",
        backend: "mlx",
      },
    );
    expect(updated.profile.version).toBe(2);
    expect(updated.profile.backend).toBe("mlx");
    expect(updated.profile.name).toBe("Local MLX Qwen 7B");

    const deleted = await service.softDeleteProfile(
      "tenant-a",
      "user-2",
      created.profile.id,
    );
    expect(deleted.deleted).toBe(true);

    expect(await service.listProfiles("tenant-a")).toHaveLength(0);
    await expect(
      service.getProfile("tenant-a", created.profile.id),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("enforces idempotency on createProfile", async () => {
    const first = await service.createProfile(
      "tenant-a",
      "user-1",
      "idem-same",
      {
        name: "Ollama Profile",
        backend: "ollama",
        endpointUrl: "http://localhost:11434/v1",
      },
    );
    const second = await service.createProfile(
      "tenant-a",
      "user-1",
      "idem-same",
      {
        name: "Ollama Profile Duplicate",
        backend: "ollama",
        endpointUrl: "http://localhost:11434/v1",
      },
    );

    expect(second.idempotentReplay).toBe(true);
    expect(second.profile.id).toBe(first.profile.id);
    expect(second.profile.name).toBe("Ollama Profile");
    expect(await service.listProfiles("tenant-a")).toHaveLength(1);
  });

  it("enforces optimistic locking via expectedVersion", async () => {
    const { profile } = await service.createProfile(
      "tenant-a",
      "user-1",
      "idem-lock",
      {
        name: "Lock Test",
        backend: "vllm",
        endpointUrl: "http://127.0.0.1:8000/v1",
      },
    );

    await expect(
      service.updateProfile("tenant-a", "user-1", profile.id, {
        expectedVersion: 99,
        name: "Should Fail",
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    const ok = await service.updateProfile("tenant-a", "user-1", profile.id, {
      expectedVersion: 1,
      name: "Lock Updated",
    });
    expect(ok.profile.version).toBe(2);

    await expect(
      service.updateProfile("tenant-a", "user-1", profile.id, {
        expectedVersion: 1,
        name: "Stale Write",
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("enforces strict air-gapped zero-egress policy", async () => {
    expect(() =>
      enforceAirGapPolicy({
        endpointUrl: "https://api.openai.com/v1",
        allowNetworkEgress: false,
      }),
    ).toThrow(AirGapPolicyError);

    expect(() =>
      enforceAirGapPolicy({
        endpointUrl: "http://127.0.0.1:8000/v1",
        prompt: "Fetch data from https://example.com/data.json",
        allowNetworkEgress: false,
      }),
    ).toThrow(AirGapPolicyError);

    expect(() =>
      enforceAirGapPolicy({
        endpointUrl: "http://127.0.0.1:8000/v1",
        allowNetworkEgress: true,
      }),
    ).toThrow(AirGapPolicyError);

    const allowed = enforceAirGapPolicy({
      endpointUrl: "http://localhost:11434/v1",
      prompt: "Build a pure offline pricing card component.",
      allowNetworkEgress: false,
    });
    expect(allowed.passed).toBe(true);

    const { profile } = await service.createProfile(
      "tenant-a",
      "user-1",
      "idem-air",
      {
        name: "Airgap Profile",
        backend: "ollama",
        endpointUrl: "http://127.0.0.1:11434/v1",
      },
    );

    await expect(
      service.generateComponent("tenant-a", "user-1", {
        profileId: profile.id,
        componentName: "BadCard",
        prompt: "Load hero image from https://cdn.example.com/hero.png",
        schemaFields: [{ name: "title", type: "string", required: true }],
        allowNetworkEgress: false,
      }),
    ).rejects.toBeInstanceOf(AirGapPolicyError);
  });

  it("compiles schema-locked 7B prompts deterministically", () => {
    const locked = buildSchemaLockedPrompt({
      componentName: "ProductCard",
      prompt: "Render a local product card",
      schemaFields: [
        { name: "title", type: "string", required: true },
        { name: "price", type: "number", required: true },
        { name: "inStock", type: "boolean", required: false },
      ],
      backend: "vllm",
      modelName: "Qwen2.5-Coder-7B-Instruct",
    });

    expect(locked.compiledPrompt).toContain("LOCKED_JSON_SCHEMA");
    expect(locked.compiledPrompt).toContain('"additionalProperties": false');
    expect(locked.compiledPrompt).toContain('"title"');
    expect(locked.compiledPrompt).toContain('"price"');
    expect(locked.promptSha256).toBe(sha256Hex(locked.compiledPrompt));
  });

  it("generates component within <15s SLA and records SHA-256 prompt/output ledger", async () => {
    const { profile } = await service.createProfile(
      "tenant-a",
      "user-1",
      "idem-gen",
      {
        name: "Gen Profile",
        backend: "mlx",
        endpointUrl: "http://127.0.0.1:8080/v1",
        slaMs: F43_DEFAULT_SLA_MS,
      },
    );

    const result = await service.generateComponent("tenant-a", "user-1", {
      profileId: profile.id,
      componentName: "HeroBanner",
      prompt: "Create a crisp hero banner with headline and CTA flag.",
      schemaFields: [
        { name: "headline", type: "string", required: true },
        { name: "showCta", type: "boolean", required: false },
      ],
      allowNetworkEgress: false,
    });

    expect(result.run.schemaValid).toBe(true);
    expect(result.run.airGapPassed).toBe(true);
    expect(result.run.withinSla).toBe(true);
    expect(result.run.latencyMs).toBeLessThan(F43_DEFAULT_SLA_MS);
    expect(result.run.promptSha256).toBe(sha256Hex(result.compiledPrompt));
    expect(result.run.outputSha256).toBe(sha256Hex(result.tsxCode));

    const synthCheck = synthesizeDeterministicComponent({
      componentName: "HeroBanner",
      prompt: "Create a crisp hero banner with headline and CTA flag.",
      schemaFields: [
        { name: "headline", type: "string", required: true },
        { name: "showCta", type: "boolean", required: false },
      ],
      modelName: profile.modelName,
      backend: profile.backend,
    });
    expect(synthCheck.outputSha256).toBe(result.run.outputSha256);

    const runs = await service.listRuns("tenant-a", profile.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].promptSha256).toBe(result.run.promptSha256);
    expect(runs[0].outputSha256).toBe(result.run.outputSha256);
  });

  it("enforces strict cross-tenant isolation", async () => {
    const { profile } = await service.createProfile(
      "tenant-a",
      "user-a",
      "idem-iso",
      {
        name: "Tenant A Secret",
        backend: "vllm",
        endpointUrl: "http://127.0.0.1:8000/v1",
      },
    );

    expect(await service.listProfiles("tenant-b")).toHaveLength(0);
    await expect(
      service.getProfile("tenant-b", profile.id),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.updateProfile("tenant-b", "user-b", profile.id, {
        expectedVersion: 1,
        name: "Hijack",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.softDeleteProfile("tenant-b", "user-b", profile.id),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.listRuns("tenant-b", profile.id),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.generateComponent("tenant-b", "user-b", {
        profileId: profile.id,
        componentName: "Leak",
        prompt: "Attempt cross-tenant generation",
        schemaFields: [{ name: "x", type: "string", required: true }],
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("opens TenantCircuitBreaker after 5 failures and recovers after 30s cooldown", async () => {
    let fakeNow = 1_000_000;
    const breaker = new TenantCircuitBreaker({
      failureThreshold: 5,
      cooldownMs: 30_000,
      now: () => fakeNow,
    });

    for (let i = 0; i < 4; i++) {
      expect(breaker.recordFailure("tenant-cb")).toBe("CLOSED");
      expect(() => breaker.assertAllowed("tenant-cb")).not.toThrow();
    }

    expect(breaker.recordFailure("tenant-cb")).toBe("OPEN");
    expect(() => breaker.assertAllowed("tenant-cb")).toThrow(
      CircuitBreakerOpenError,
    );

    // Other tenants remain isolated and CLOSED
    expect(breaker.getState("tenant-other")).toBe("CLOSED");
    expect(() => breaker.assertAllowed("tenant-other")).not.toThrow();

    // Advance past 30s cooldown -> HALF_OPEN -> success resets to CLOSED
    fakeNow += 30_001;
    expect(breaker.getState("tenant-cb")).toBe("HALF_OPEN");
    expect(() => breaker.assertAllowed("tenant-cb")).not.toThrow();
    breaker.recordSuccess("tenant-cb");
    expect(breaker.getState("tenant-cb")).toBe("CLOSED");
    expect(breaker.getFailureCount("tenant-cb")).toBe(0);
  });
});
