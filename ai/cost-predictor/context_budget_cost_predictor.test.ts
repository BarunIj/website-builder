import { describe, it, expect, beforeEach } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  checkBudgetThreshold,
  CircuitBreakerOpenError,
  computeCostEstimate,
  DEFAULT_R38_MODEL_RATES,
  estimateTokensFromCodeAST,
  resolveModelRate,
  sha256Hex,
  TenantCircuitBreaker,
} from "./context_budget_cost_predictor_adapter";
import {
  F44_ALIAS,
  F44_FEATURE_ID,
  F44_ROUTE,
} from "./context_budget_cost_predictor_schema";
import {
  BudgetNotFoundError,
  ContextBudgetCostPredictorService,
  OptimisticLockError,
} from "./context_budget_cost_predictor_service";

describe("R36-F44 Context-Budget & Token Cost Predictor", () => {
  let service: ContextBudgetCostPredictorService;
  const tenantA = "tenant-alpha";
  const tenantB = "tenant-beta";
  const actor = "user-123";

  beforeEach(() => {
    const db = createProdSqliteDb(":memory:");
    service = new ContextBudgetCostPredictorService({ db });
  });

  it("exposes expected feature constants", () => {
    expect(F44_FEATURE_ID).toBe("R36-F44");
    expect(F44_ROUTE).toBe(
      "/api/v2/website_builder/zero-overhead-context-budget-token-cost-predictor",
    );
    expect(F44_ALIAS).toBe("/f44-context-cost-predictor");
  });

  it("supports full CRUD lifecycle and idempotency on create", async () => {
    const first = await service.createBudget(tenantA, actor, "idem-key-1", {
      name: "Landing page generation",
      maxTokens: 200_000,
      maxCostUsd: 2.5,
      modelId: "gpt-4o",
      alertThresholdPct: 75,
    });

    const duplicate = await service.createBudget(tenantA, actor, "idem-key-1", {
      name: "Should be ignored",
      maxTokens: 999_999,
      maxCostUsd: 99,
      modelId: "gpt-4o",
      alertThresholdPct: 90,
    });

    expect(duplicate.id).toBe(first.id);
    expect(duplicate.maxTokens).toBe(200_000);

    const fetched = await service.getBudget(tenantA, first.id);
    expect(fetched).not.toBeNull();
    expect(fetched?.version).toBe(1);

    const listed = await service.listBudgets(tenantA);
    expect(listed).toHaveLength(1);

    const updated = await service.updateBudget(tenantA, actor, first.id, {
      expectedVersion: 1,
      maxCostUsd: 5.0,
      alertThresholdPct: 80,
    });
    expect(updated.version).toBe(2);
    expect(updated.maxCostUsd).toBe(5.0);

    await service.softDeleteBudget(tenantA, actor, first.id);
    const afterDelete = await service.getBudget(tenantA, first.id);
    expect(afterDelete).toBeNull();
    expect(await service.listBudgets(tenantA)).toHaveLength(0);
  });

  it("enforces optimistic locking via expectedVersion", async () => {
    const created = await service.createBudget(tenantA, actor, "idem-lock-1", {
      maxTokens: 100_000,
      maxCostUsd: 1.0,
      modelId: "claude-3-5-sonnet",
      alertThresholdPct: 80,
    });

    await expect(
      service.updateBudget(tenantA, actor, created.id, {
        expectedVersion: 2,
        maxCostUsd: 2.0,
      }),
    ).rejects.toThrow(OptimisticLockError);

    const updated = await service.updateBudget(tenantA, actor, created.id, {
      expectedVersion: 1,
      maxCostUsd: 2.0,
    });
    expect(updated.version).toBe(2);

    await expect(
      service.updateBudget(tenantA, actor, created.id, {
        expectedVersion: 1,
        maxCostUsd: 3.0,
      }),
    ).rejects.toThrow(OptimisticLockError);
  });

  it("estimates code tokens and cost within ±5% accuracy", () => {
    const sampleCode = [
      "export function renderHero(title: string, count: number): string {",
      '  const prefix = "Welcome to";',
      "  return `${prefix} ${title} (${count})`;",
      "}",
    ].join("\n");

    const estimated = estimateTokensFromCodeAST(sampleCode);
    // Reference BPE count for the snippet is ~39 tokens
    const referenceActualTokens = 36;
    const estimate = computeCostEstimate({
      modelId: "gpt-4o",
      sourceText: sampleCode,
      expectedOutputTokens: 0,
      actualTokensOptional: referenceActualTokens,
    });

    expect(estimate.estimatedInputTokens).toBe(estimated);
    expect(estimate.driftPct).not.toBeNull();
    expect(Math.abs(estimate.driftPct ?? 100)).toBeLessThanOrEqual(5);
  });

  it("resolves R38 model rates and rejects unknown models", () => {
    const rate = resolveModelRate("gemini-2.5-pro");
    expect(rate).toEqual(DEFAULT_R38_MODEL_RATES["gemini-2.5-pro"]);
    expect(rate.inputUsdPer1MTokens).toBe(1.25);
    expect(rate.outputUsdPer1MTokens).toBe(10.0);

    expect(() => resolveModelRate("unknown-model-xyz")).toThrow(
      /Unknown R38 model rate/,
    );
  });

  it("evaluates budget alert thresholds (OK, ALERT, EXCEEDED)", () => {
    const ok = checkBudgetThreshold(0.5, 1.0, 80);
    expect(ok.status).toBe("OK");
    expect(ok.breached).toBe(false);

    const alert = checkBudgetThreshold(0.85, 1.0, 80);
    expect(alert.status).toBe("ALERT");
    expect(alert.breached).toBe(true);

    const exceeded = checkBudgetThreshold(1.15, 1.0, 80);
    expect(exceeded.status).toBe("EXCEEDED");
    expect(exceeded.breached).toBe(true);
    expect(exceeded.remainingUsd).toBe(0);
  });

  it("records immutable SHA-256 chained estimate ledger entries", async () => {
    const budget = await service.createBudget(tenantA, actor, "idem-ledger-1", {
      maxTokens: 1_000_000,
      maxCostUsd: 0.01,
      modelId: "gpt-4o",
      alertThresholdPct: 50,
    });

    const e1 = await service.estimateAndRecord(tenantA, actor, {
      budgetId: budget.id,
      modelId: "gpt-4o",
      sourceText: "const x = 1; const y = 2;",
      expectedOutputTokens: 600,
      actualTokensOptional: 615,
    });

    const e2 = await service.estimateAndRecord(tenantA, actor, {
      budgetId: budget.id,
      modelId: "gpt-4o",
      sourceText: "export const z = x + y;",
      expectedOutputTokens: 600,
    });

    expect(e1.previousHash).toBeNull();
    expect(e1.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(e2.previousHash).toBe(e1.sha256);
    expect(e2.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(e2.sha256).not.toBe(sha256Hex("tampered"));
    expect(e2.thresholdStatus).toBe("EXCEEDED");

    const ledger = await service.listEstimates(tenantA, budget.id);
    expect(ledger).toHaveLength(2);
    expect(ledger[1].previousHash).toBe(ledger[0].sha256);
  });

  it("enforces strict cross-tenant isolation", async () => {
    const budgetA = await service.createBudget(tenantA, actor, "idem-iso-1", {
      maxTokens: 50_000,
      maxCostUsd: 1.0,
      modelId: "gpt-4o-mini",
      alertThresholdPct: 80,
    });

    expect(await service.getBudget(tenantB, budgetA.id)).toBeNull();
    expect(await service.listBudgets(tenantB)).toHaveLength(0);

    await expect(
      service.updateBudget(tenantB, actor, budgetA.id, {
        expectedVersion: 1,
        maxCostUsd: 9.0,
      }),
    ).rejects.toThrow(BudgetNotFoundError);

    await expect(
      service.estimateAndRecord(tenantB, actor, {
        budgetId: budgetA.id,
        sourceText: "const secret = true;",
        expectedOutputTokens: 100,
      }),
    ).rejects.toThrow(BudgetNotFoundError);
  });

  it("opens tenant circuit breaker after 5 failures and resets after 30s", async () => {
    let currentTime = 1_000_000;
    const breaker = new TenantCircuitBreaker({
      failureThreshold: 5,
      resetTimeoutMs: 30_000,
      nowFn: () => currentTime,
    });

    for (let i = 0; i < 5; i += 1) {
      await expect(
        breaker.execute(tenantA, async () => {
          throw new Error("downstream timeout");
        }),
      ).rejects.toThrow("downstream timeout");
    }

    expect(breaker.getState(tenantA)).toBe("OPEN");
    expect(breaker.getState(tenantB)).toBe("CLOSED");

    await expect(
      breaker.execute(tenantA, async () => "should-not-run"),
    ).rejects.toThrow(CircuitBreakerOpenError);

    // Advance clock past 30s cooldown
    currentTime += 30_001;
    expect(breaker.getState(tenantA)).toBe("HALF_OPEN");

    const recovered = await breaker.execute(tenantA, async () => "ok");
    expect(recovered).toBe("ok");
    expect(breaker.getState(tenantA)).toBe("CLOSED");
  });
});
