import type { ApiEndpointSpec } from "./frozen_v1_0_openapi_grpc_typed_client_sdks_schema";
import { beforeEach, describe, expect, it } from "vitest";
import { websiteBuilderApiKeyGrantsF16 } from "../../src/db/prod_schema";
import {
  createProdSqliteDb,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
} from "../../src/server/prod/db_repositories";
import { SdkScopeGrantError } from "./frozen_v1_0_openapi_grpc_typed_client_sdks_adapter";
import { FrozenOpenApiGrpcSdkService } from "./frozen_v1_0_openapi_grpc_typed_client_sdks_service";

describe("R36-F16 Frozen v1.0 OpenAPI/gRPC & Typed Client SDKs (100% Production Depth)", () => {
  let service: FrozenOpenApiGrpcSdkService;
  let ledger: DrizzleUsageLedgerRepository;

  beforeEach(() => {
    const db = createProdSqliteDb(":memory:");
    const repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderApiKeyGrantsF16,
    );
    ledger = new DrizzleUsageLedgerRepository(db);
    service = new FrozenOpenApiGrpcSdkService(repo, ledger);
  });

  const sampleEndpoints: ApiEndpointSpec[] = [
    {
      operationId: "listProjects",
      method: "GET" as const,
      path: "/api/v1/projects",
      summary: "List tenant projects",
      requestFields: {},
      responseFields: { id: "string" as const, count: "number" as const },
      requiredScopes: ["read:projects"],
    },
    {
      operationId: "createProject",
      method: "POST" as const,
      path: "/api/v1/projects",
      summary: "Create a tenant project",
      requestFields: { name: "string" as const },
      responseFields: { id: "string" as const },
      requiredScopes: ["write:projects"],
    },
  ];

  it("compiles OpenAPI 3.1, TypeScript SDK, and Proto3 gRPC stubs with deterministic SHA-256 freeze hash", () => {
    const res = service.create({
      tenantId: "tenant_alpha",
      actorId: "actor_1",
      idempotencyKey: "f16-freeze-1",
      input: {
        contractVersion: "v1.0.0",
        serviceName: "website-builder",
        targetLanguages: ["typescript", "grpc_proto3", "python", "go"],
        endpoints: sampleEndpoints,
        grantedScopes: ["read:projects", "write:projects"],
        freezeContract: true,
      },
    });

    expect(res.deduplicated).toBe(false);
    expect(res.row.status).toBe("frozen");
    expect(res.bundle?.freezeSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(res.bundle?.artifacts.typescript).toContain(
      "export class WebsiteBuilderClient",
    );
    expect(res.bundle?.artifacts.grpc_proto3).toContain('syntax = "proto3";');
    expect(res.bundle?.artifacts.python).toContain(
      "class WebsiteBuilderClient:",
    );
    expect(res.bundle?.artifacts.go).toContain(
      "type WebsiteBuilderClient struct",
    );
    expect(res.event.type).toBe(
      "com.atelier.r36.frozen_v1_0_openapi_grpc_typed_client_sdks.v1",
    );

    // Idempotent replay returns identical row without duplicate write
    const replay = service.create({
      tenantId: "tenant_alpha",
      actorId: "actor_1",
      idempotencyKey: "f16-freeze-1",
      input: {
        contractVersion: "v1.0.0",
        serviceName: "website-builder",
        targetLanguages: ["typescript"],
        endpoints: sampleEndpoints,
        grantedScopes: ["read:projects", "write:projects"],
        freezeContract: true,
      },
    });
    expect(replay.deduplicated).toBe(true);
    expect(replay.row.id).toBe(res.row.id);
  });

  it("rejects insufficient API key scope grants with SdkScopeGrantError", () => {
    expect(() =>
      service.create({
        tenantId: "tenant_alpha",
        actorId: "actor_1",
        idempotencyKey: "f16-bad-scope",
        input: {
          contractVersion: "v1.0.0",
          serviceName: "website-builder",
          targetLanguages: ["typescript"],
          endpoints: sampleEndpoints,
          grantedScopes: ["read:projects"],
          freezeContract: true,
        },
      }),
    ).toThrow(SdkScopeGrantError);
  });

  it("enforces optimistic locking, tenant isolation, degraded fallback, SSE, and < 15ms gateway SLA", () => {
    const created = service.create({
      tenantId: "tenant_alpha",
      actorId: "actor_1",
      idempotencyKey: "f16-lock-test",
      input: {
        contractVersion: "v1.0.0",
        serviceName: "website-builder",
        targetLanguages: ["typescript"],
        endpoints: sampleEndpoints,
        grantedScopes: ["*"],
        freezeContract: true,
      },
    });

    expect(service.getById("tenant_beta", created.row.id)).toBeNull();
    expect(service.findOwnerTenantById(created.row.id)).toBe("tenant_alpha");

    const updated = service.update({
      tenantId: "tenant_alpha",
      actorId: "actor_1",
      id: created.row.id,
      input: { expectedVersion: 1, status: "deprecated" },
    });
    expect(updated?.version).toBe(2);

    expect(() =>
      service.update({
        tenantId: "tenant_alpha",
        actorId: "actor_1",
        id: created.row.id,
        input: { expectedVersion: 1, status: "frozen" },
      }),
    ).toThrow(OptimisticLockError);

    const sse = service.streamSse("tenant_alpha", created.row.id);
    expect(sse).toContain(
      "event: com.atelier.r36.frozen_v1_0_openapi_grpc_typed_client_sdks.v1",
    );

    const degraded = service.create({
      tenantId: "tenant_alpha",
      actorId: "actor_1",
      idempotencyKey: "f16-degraded",
      input: {
        contractVersion: "v1.0.0",
        serviceName: "website-builder",
        targetLanguages: ["typescript"],
        endpoints: sampleEndpoints,
        grantedScopes: ["*"],
        freezeContract: true,
        simulateDegraded: true,
      },
    });
    expect(degraded.degraded).toBe(true);
    expect(degraded.row.status).toBe("degraded_fallback");

    // < 15ms SLA check for SDK generation + scope validation
    const gen = service.generateSdk({
      tenantId: "tenant_alpha",
      actorId: "actor_1",
      input: {
        contractVersion: "v1.0.0",
        serviceName: "website-builder",
        targetLanguage: "typescript",
        endpoints: sampleEndpoints,
        grantedScopes: ["*"],
      },
    });
    expect(gen.latencyMs).toBeLessThan(15);
    expect(
      ledger.listByTenant("tenant_alpha", "R36-F16").length,
    ).toBeGreaterThan(0);
  });
});
