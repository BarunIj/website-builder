import { describe, expect, it } from "vitest";
import * as schema from "../../src/db/prod_schema";
import {
  createProdSqliteDb,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  detectSchemaDrift,
  evaluateIdorProbes,
  evaluateLoadAndSla,
  generateIdorProbeMatrix,
} from "./automated_contract_load_regression_ci_suite_adapter";
import {
  DEFAULT_MAX_PIPELINE_DURATION_MS,
  type OpenApiEndpointContract,
  R36_F15_CLOUDEVENT_TYPE,
  R36_F15_FEATURE_ID,
} from "./automated_contract_load_regression_ci_suite_schema";
import { AutomatedContractLoadRegressionCiSuiteService } from "./automated_contract_load_regression_ci_suite_service";

function makeHarness(breaker?: TenantCircuitBreaker) {
  const db = createProdSqliteDb(":memory:");
  const repo = new DrizzleFeatureStateRepository(
    db,
    schema.websiteBuilderCiQualitySnapshotsF15,
  );
  const usageLedger = new DrizzleUsageLedgerRepository(db);
  const service = new AutomatedContractLoadRegressionCiSuiteService(
    repo,
    usageLedger,
    breaker,
  );
  return { db, repo, usageLedger, service };
}

const baseContract: OpenApiEndpointContract[] = [
  {
    method: "GET",
    path: "/v1/projects",
    requiredFields: ["id", "name"],
    fieldTypes: {
      id: "string",
      name: "string",
      retries: "number",
    },
  },
  {
    method: "POST",
    path: "/v1/projects",
    requiredFields: ["name"],
    fieldTypes: {
      name: "string",
    },
  },
];

describe("R36-F15 Automated Contract, Load & Regression CI Suite", () => {
  it("flags removed endpoint, removed field, type change, and newly added required field as breaking", () => {
    const candidateContract: OpenApiEndpointContract[] = [
      {
        method: "GET",
        path: "/v1/projects",
        requiredFields: ["id", "name", "ownerId"],
        fieldTypes: {
          id: "string",
          name: "number",
          ownerId: "string",
        },
      },
    ];

    const drift = detectSchemaDrift(baseContract, candidateContract);
    expect(drift.compatible).toBe(false);
    expect(drift.breakingChanges.map((c) => c.kind)).toEqual(
      expect.arrayContaining([
        "removed_endpoint",
        "removed_field",
        "type_change",
        "new_required_field",
      ]),
    );
  });

  it("allows additive endpoint and optional field as compatible and records usage ledger on standalone check", () => {
    const { service, usageLedger } = makeHarness();
    const candidateContract: OpenApiEndpointContract[] = [
      {
        method: "GET",
        path: "/v1/projects",
        requiredFields: ["id", "name"],
        fieldTypes: {
          id: "string",
          name: "string",
          retries: "number",
          description: "string",
        },
      },
      {
        method: "POST",
        path: "/v1/projects",
        requiredFields: ["name"],
        fieldTypes: {
          name: "string",
        },
      },
      {
        method: "DELETE",
        path: "/v1/projects/:id",
        requiredFields: ["id"],
        fieldTypes: {
          id: "string",
        },
      },
    ];

    const result = service.checkSchemaDrift({
      tenantId: "tenant-a",
      actorId: "actor-1",
      input: {
        baselineContract: baseContract,
        candidateContract,
      },
    });

    expect(result.drift.compatible).toBe(true);
    expect(result.drift.breakingChanges).toHaveLength(0);
    expect(result.drift.nonBreakingChanges.map((c) => c.kind)).toEqual(
      expect.arrayContaining(["added_optional_field", "added_endpoint"]),
    );
    expect(result.cloudEvent.type).toBe(R36_F15_CLOUDEVENT_TYPE);

    const ledgerRows = usageLedger.listByTenant("tenant-a", R36_F15_FEATURE_ID);
    expect(ledgerRows).toHaveLength(1);
    expect(ledgerRows[0].operation).toBe("ci_suite.schema_drift_check");
  });

  it("generates deterministic IDOR probe matrices, passes when cross-tenant returns 403, and fails on 200 leak", () => {
    const matrixA = generateIdorProbeMatrix({
      tenantIds: ["tenant-a", "tenant-b", "tenant-c"],
      seed: "r36-f15-seed",
      observeStatus: (actor, resource) => (actor === resource ? 200 : 403),
    });
    const matrixB = generateIdorProbeMatrix({
      tenantIds: ["tenant-a", "tenant-b", "tenant-c"],
      seed: "r36-f15-seed",
      observeStatus: (actor, resource) => (actor === resource ? 200 : 403),
    });
    expect(matrixA).toEqual(matrixB);
    expect(matrixA.length).toBe(9);

    const passingEval = evaluateIdorProbes(matrixA);
    expect(passingEval.passed).toBe(true);
    expect(passingEval.crossTenantProbes).toBe(6);
    expect(passingEval.leaks).toHaveLength(0);

    const leakingProbes = generateIdorProbeMatrix({
      tenantIds: ["tenant-a", "tenant-b"],
      seed: 1337,
      observeStatus: (actor, resource) =>
        actor === "tenant-a" && resource === "tenant-b"
          ? 200
          : actor === resource
            ? 200
            : 403,
    });
    const failingEval = evaluateIdorProbes(leakingProbes);
    expect(failingEval.passed).toBe(false);
    expect(failingEval.leaks).toHaveLength(1);
    expect(failingEval.leaks[0].actorTenantId).toBe("tenant-a");
    expect(failingEval.leaks[0].resourceTenantId).toBe("tenant-b");

    const { service } = makeHarness();
    const failedSuite = service.create({
      tenantId: "tenant-a",
      actorId: "actor-ci",
      idempotencyKey: "idor-fail-1",
      input: {
        suiteName: "idor-leak-suite",
        baselineContract: baseContract,
        candidateContract: baseContract,
        idorProbes: leakingProbes,
        loadSamples: [
          { endpoint: "/v1/projects", latencyMs: 25, statusCode: 200 },
        ],
        pipelineDurationMs: 12_000,
      },
    });
    expect(failedSuite.row.status).toBe("failed");
    expect(failedSuite.payload.idorEvaluation.leaks).toHaveLength(1);
  });

  it("computes P50/P95/P99 latency percentiles, error rate, and enforces < 8 min SLA", () => {
    const samples = Array.from({ length: 100 }, (_, i) => ({
      endpoint: "/v1/projects",
      latencyMs: i + 1,
      statusCode: i >= 95 ? 500 : 200,
    }));

    const withinSla = evaluateLoadAndSla({
      loadSamples: samples,
      pipelineDurationMs: DEFAULT_MAX_PIPELINE_DURATION_MS - 1,
    });
    expect(withinSla.p50Ms).toBe(50);
    expect(withinSla.p95Ms).toBe(95);
    expect(withinSla.p99Ms).toBe(99);
    expect(withinSla.errorCount).toBe(5);
    expect(withinSla.errorRate).toBeCloseTo(0.05);
    expect(withinSla.withinPipelineSla).toBe(true);

    const exceededSla = evaluateLoadAndSla({
      loadSamples: samples,
      pipelineDurationMs: DEFAULT_MAX_PIPELINE_DURATION_MS,
    });
    expect(exceededSla.withinPipelineSla).toBe(false);

    const { service } = makeHarness();
    const failedBySla = service.create({
      tenantId: "tenant-a",
      actorId: "actor-ci",
      idempotencyKey: "sla-fail-1",
      input: {
        suiteName: "slow-ci-suite",
        baselineContract: baseContract,
        candidateContract: baseContract,
        idorProbes: [
          {
            actorTenantId: "tenant-a",
            resourceTenantId: "tenant-a",
            expectedStatus: 200,
            observedStatus: 200,
          },
          {
            actorTenantId: "tenant-a",
            resourceTenantId: "tenant-b",
            expectedStatus: 403,
            observedStatus: 403,
          },
        ],
        loadSamples: samples,
        pipelineDurationMs: 480_000,
      },
    });
    expect(failedBySla.row.status).toBe("failed");
    expect(failedBySla.payload.loadAndSla.withinPipelineSla).toBe(false);
  });

  it("supports degraded fallback, idempotency deduplication, CRUD with optimistic lock, and SSE streaming", () => {
    const breaker = new TenantCircuitBreaker(1, 30_000, 30_000);
    const { service } = makeHarness(breaker);

    const request = {
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "suite-idem-1",
      input: {
        suiteName: "nightly-contract-suite",
        baselineContract: baseContract,
        candidateContract: baseContract,
        idorProbes: [
          {
            actorTenantId: "tenant-a",
            resourceTenantId: "tenant-a",
            expectedStatus: 200,
            observedStatus: 200,
          },
          {
            actorTenantId: "tenant-a",
            resourceTenantId: "tenant-b",
            expectedStatus: 403,
            observedStatus: 403,
          },
        ],
        loadSamples: [
          { endpoint: "/v1/projects", latencyMs: 18, statusCode: 200 },
        ],
        pipelineDurationMs: 45_000,
      },
    } satisfies Parameters<typeof service.create>[0];
    const created = service.create(request);
    expect(created.row.status).toBe("passed");
    expect(created.deduplicated).toBe(false);
    expect(created.cloudEvent.type).toBe(R36_F15_CLOUDEVENT_TYPE);

    expect(() =>
      service.create({
        ...request,
        input: { ...request.input, loadSamples: [] },
      }),
    ).toThrow("different evidence");
    const replay = service.create(request);
    expect(replay.deduplicated).toBe(true);
    expect(replay.row.id).toBe(created.row.id);

    const degraded = service.create({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "suite-degraded-1",
      input: {
        suiteName: "degraded-suite",
        baselineContract: baseContract,
        candidateContract: baseContract,
        idorProbes: [],
        loadSamples: [],
      },
    });
    expect(degraded.row.status).toBe("degraded_fallback");
    expect(degraded.payload.degradedReason).toBe("incomplete_evidence");

    breaker.recordFailure("tenant-b");
    const breakerDegraded = service.create({
      tenantId: "tenant-b",
      actorId: "actor-2",
      idempotencyKey: "suite-breaker-1",
      input: {
        suiteName: "breaker-suite",
        baselineContract: baseContract,
        candidateContract: baseContract,
        idorProbes: [],
        loadSamples: [],
      },
    });
    expect(breakerDegraded.row.status).toBe("degraded_fallback");
    expect(breakerDegraded.payload.degradedReason).toBe("circuit_breaker_open");

    expect(service.list("tenant-a")).toHaveLength(2);
    expect(service.getById("tenant-a", created.row.id)?.id).toBe(
      created.row.id,
    );
    expect(service.findOwnerTenantById(created.row.id)).toBe("tenant-a");

    const updated = service.update({
      tenantId: "tenant-a",
      actorId: "actor-1",
      id: created.row.id,
      input: { expectedVersion: 1, status: "failed" },
    });
    expect(updated?.status).toBe("failed");
    expect(updated?.version).toBe(2);

    expect(() =>
      service.update({
        tenantId: "tenant-a",
        actorId: "actor-1",
        id: created.row.id,
        input: { expectedVersion: 1 },
      }),
    ).toThrow(OptimisticLockError);

    const sse = service.streamSse("tenant-a");
    expect(sse).toContain(`event: ${R36_F15_CLOUDEVENT_TYPE}`);
    expect(sse).toContain(`id: ${created.row.id}`);
    expect(sse).not.toContain(breakerDegraded.row.id);

    expect(
      service.softDelete({
        tenantId: "tenant-a",
        actorId: "actor-1",
        id: created.row.id,
      }),
    ).toBe(true);
    expect(service.getById("tenant-a", created.row.id)).toBeNull();
  });
});
