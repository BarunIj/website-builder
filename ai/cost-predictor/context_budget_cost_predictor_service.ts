import * as schema from "../../src/db/prod_schema";
import { randomUUID } from "node:crypto";
import {
  DrizzleCostEstimateRepository,
  DrizzleFeatureStateRepository,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  checkBudgetThreshold,
  computeCostEstimate,
  resolveModelRate,
  sha256Hex,
  TenantCircuitBreaker,
  type CloudEventV1,
  type ModelRate,
} from "./context_budget_cost_predictor_adapter";
import {
  BudgetCreateSchema,
  BudgetPatchSchema,
  EstimateCostSchema,
  F44_FEATURE_ID,
  type BudgetCreateInput,
  type BudgetPatchInput,
  type BudgetRecord,
  type CostEstimateRecord,
  type EstimateCostInput,
} from "./context_budget_cost_predictor_schema";

export class BudgetNotFoundError extends Error {
  constructor(budgetId: string) {
    super(`Budget not found: ${budgetId}`);
    this.name = "BudgetNotFoundError";
  }
}

export class OptimisticLockError extends Error {
  public readonly expectedVersion: number;
  public readonly actualVersion: number;

  constructor(
    budgetId: string,
    expectedVersion: number,
    actualVersion: number,
  ) {
    super(
      `Version conflict on budget ${budgetId}: expected ${expectedVersion}, actual ${actualVersion}`,
    );
    this.name = "OptimisticLockError";
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export interface ContextBudgetCostPredictorServiceDeps {
  db: ProdDb;
  circuitBreaker?: TenantCircuitBreaker;
  rates?: Record<string, ModelRate>;
  onEvent?: (event: CloudEventV1<Record<string, unknown>>) => void;
}

export class ContextBudgetCostPredictorService {
  private readonly stateRepo: DrizzleFeatureStateRepository<
    typeof schema.websiteBuilderContextBudgetCostPredictorF44
  >;
  private readonly estimateRepo: DrizzleCostEstimateRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly rates?: Record<string, ModelRate>;
  private readonly onEvent?: (
    event: CloudEventV1<Record<string, unknown>>,
  ) => void;

  constructor(deps: ContextBudgetCostPredictorServiceDeps) {
    this.stateRepo = new DrizzleFeatureStateRepository(
      deps.db,
      schema.websiteBuilderContextBudgetCostPredictorF44,
    );
    this.estimateRepo = new DrizzleCostEstimateRepository(deps.db);
    this.circuitBreaker =
      deps.circuitBreaker ??
      new TenantCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 30_000 });
    this.rates = deps.rates;
    this.onEvent = deps.onEvent;
  }

  private emit(
    type: string,
    tenantId: string,
    subject: string,
    data: Record<string, unknown>,
  ): void {
    const event = buildCloudEvent({ type, tenantId, subject, data });
    if (this.onEvent) {
      this.onEvent(event);
    }
  }

  async createBudget(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: BudgetCreateInput,
  ): Promise<BudgetRecord> {
    return this.circuitBreaker.execute(tenantId, async () => {
      const parsed = BudgetCreateSchema.parse(rawInput);
      // Validate model rate exists in R38 table
      resolveModelRate(parsed.modelId, this.rates);

      const existing = await this.stateRepo.findByIdempotencyKey(
        tenantId,
        idempotencyKey,
      );
      if (existing) {
        if (
          typeof (existing as { payloadJson?: string }).payloadJson === "string"
        ) {
          return JSON.parse(
            (existing as { payloadJson: string }).payloadJson,
          ) as BudgetRecord;
        }
        return existing as unknown as BudgetRecord;
      }

      const now = new Date().toISOString();
      const id = randomUUID();
      const record: BudgetRecord = {
        id,
        tenantId,
        name: parsed.name ?? `${parsed.modelId} budget`,
        maxTokens: parsed.maxTokens,
        maxCostUsd: parsed.maxCostUsd,
        modelId: parsed.modelId,
        alertThresholdPct: parsed.alertThresholdPct,
        status: "active",
        version: 1,
        createdAt: now,
        updatedAt: now,
        createdBy: actorId,
        updatedBy: actorId,
        deletedAt: null,
        ...(parsed.metadata ? { metadata: parsed.metadata } : {}),
      };

      this.stateRepo.create({
        id: record.id,
        tenantId,
        idempotencyKey,
        status: record.status,
        payload: record,
      });

      this.emit(`${F44_FEATURE_ID}.budget.created`, tenantId, id, {
        budgetId: id,
        modelId: record.modelId,
        maxTokens: record.maxTokens,
        maxCostUsd: record.maxCostUsd,
        alertThresholdPct: record.alertThresholdPct,
        actorId,
      });

      return record;
    });
  }

  async listBudgets(tenantId: string): Promise<BudgetRecord[]> {
    return this.circuitBreaker.execute(tenantId, async () => {
      const rows = await this.stateRepo.listByTenant(tenantId);
      return rows
        .map((row) =>
          typeof (row as unknown as { payloadJson?: string }).payloadJson ===
          "string"
            ? (JSON.parse(
                (row as unknown as { payloadJson: string }).payloadJson,
              ) as BudgetRecord)
            : ((row as unknown as { payload?: BudgetRecord }).payload ??
              (row as unknown as BudgetRecord)),
        )
        .filter((b) => b.status !== "deleted");
    });
  }

  async getBudget(tenantId: string, id: string): Promise<BudgetRecord | null> {
    return this.circuitBreaker.execute(tenantId, async () => {
      const row = await this.stateRepo.findById(tenantId, id);
      if (!row) return null;
      const budget =
        typeof (row as unknown as { payloadJson?: string }).payloadJson ===
        "string"
          ? (JSON.parse(
              (row as unknown as { payloadJson: string }).payloadJson,
            ) as BudgetRecord)
          : ((row as unknown as { payload?: BudgetRecord }).payload ??
            (row as unknown as BudgetRecord));
      if (budget.status === "deleted") return null;
      return budget;
    });
  }

  async updateBudget(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: BudgetPatchInput,
  ): Promise<BudgetRecord> {
    return this.circuitBreaker.execute(tenantId, async () => {
      const parsed = BudgetPatchSchema.parse(rawInput);
      const current = await this.stateRepo.findById(tenantId, id);
      if (!current) {
        throw new BudgetNotFoundError(id);
      }

      const currentBudget =
        (current as unknown as { payload?: BudgetRecord }).payload ??
        (current as unknown as BudgetRecord);

      if (currentBudget.status === "deleted") {
        throw new BudgetNotFoundError(id);
      }

      if (currentBudget.version !== parsed.expectedVersion) {
        throw new OptimisticLockError(
          id,
          parsed.expectedVersion,
          currentBudget.version,
        );
      }

      if (parsed.modelId) {
        resolveModelRate(parsed.modelId, this.rates);
      }

      const updated: BudgetRecord = {
        ...currentBudget,
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        ...(parsed.maxTokens !== undefined
          ? { maxTokens: parsed.maxTokens }
          : {}),
        ...(parsed.maxCostUsd !== undefined
          ? { maxCostUsd: parsed.maxCostUsd }
          : {}),
        ...(parsed.modelId !== undefined ? { modelId: parsed.modelId } : {}),
        ...(parsed.alertThresholdPct !== undefined
          ? { alertThresholdPct: parsed.alertThresholdPct }
          : {}),
        ...(parsed.status !== undefined ? { status: parsed.status } : {}),
        ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {}),
        version: currentBudget.version + 1,
        updatedAt: new Date().toISOString(),
        updatedBy: actorId,
      };

      const saved = this.stateRepo.updateWithOptimisticLock({
        tenantId,
        id,
        expectedVersion: parsed.expectedVersion,
        status: updated.status,
        payload: updated,
      });

      if (!saved) {
        throw new OptimisticLockError(
          id,
          parsed.expectedVersion,
          currentBudget.version,
        );
      }

      this.emit(`${F44_FEATURE_ID}.budget.updated`, tenantId, id, {
        budgetId: id,
        version: updated.version,
        actorId,
      });

      return updated;
    });
  }

  async softDeleteBudget(
    tenantId: string,
    actorId: string,
    id: string,
  ): Promise<BudgetRecord> {
    return this.circuitBreaker.execute(tenantId, async () => {
      const current = await this.stateRepo.findById(tenantId, id);
      if (!current) {
        throw new BudgetNotFoundError(id);
      }

      const currentBudget =
        (current as unknown as { payload?: BudgetRecord }).payload ??
        (current as unknown as BudgetRecord);

      if (currentBudget.status === "deleted") {
        throw new BudgetNotFoundError(id);
      }

      const now = new Date().toISOString();
      const deleted: BudgetRecord = {
        ...currentBudget,
        status: "deleted",
        deletedAt: now,
        updatedAt: now,
        updatedBy: actorId,
        version: currentBudget.version + 1,
      };

      this.stateRepo.softDelete({ tenantId, id });

      this.emit(`${F44_FEATURE_ID}.budget.deleted`, tenantId, id, {
        budgetId: id,
        version: deleted.version,
        actorId,
      });

      return deleted;
    });
  }

  async estimateAndRecord(
    tenantId: string,
    actorId: string,
    rawInput: EstimateCostInput,
  ): Promise<CostEstimateRecord> {
    return this.circuitBreaker.execute(tenantId, async () => {
      const parsed = EstimateCostSchema.parse(rawInput);
      const budget = await this.getBudget(tenantId, parsed.budgetId);
      if (!budget) {
        throw new BudgetNotFoundError(parsed.budgetId);
      }

      const modelId = parsed.modelId ?? budget.modelId;
      const estimate = computeCostEstimate({
        modelId,
        sourceText: parsed.sourceText,
        expectedOutputTokens: parsed.expectedOutputTokens,
        actualTokensOptional: parsed.actualTokensOptional,
        rates: this.rates,
      });

      const priorEstimates = await this.estimateRepo.listByBudget(
        tenantId,
        budget.id,
      );
      const priorSpentUsd = priorEstimates.reduce(
        (sum, item) =>
          sum +
          Number(
            (
              item as unknown as {
                estimatedTotalCostUsd?: number;
                estimatedCostUsd?: string;
              }
            ).estimatedTotalCostUsd ??
              (item as unknown as { estimatedCostUsd?: string })
                .estimatedCostUsd ??
              0,
          ),
        0,
      );
      const previousHash =
        priorEstimates.length > 0
          ? ((
              priorEstimates[0] as unknown as {
                sha256?: string;
                estimateSha256?: string;
              }
            ).sha256 ??
            (priorEstimates[0] as unknown as { estimateSha256?: string })
              .estimateSha256 ??
            null)
          : null;

      const cumulativeSpentUsd = priorSpentUsd + estimate.estimatedTotalCostUsd;
      const threshold = checkBudgetThreshold(
        cumulativeSpentUsd,
        budget.maxCostUsd,
        budget.alertThresholdPct,
      );

      const id = randomUUID();
      const createdAt = new Date().toISOString();
      const ledgerPayload = JSON.stringify({
        id,
        tenantId,
        budgetId: budget.id,
        modelId: estimate.modelId,
        estimatedInputTokens: estimate.estimatedInputTokens,
        expectedOutputTokens: estimate.expectedOutputTokens,
        estimatedTotalTokens: estimate.estimatedTotalTokens,
        actualTokens: estimate.actualTokens,
        estimatedInputCostUsd: estimate.estimatedInputCostUsd,
        estimatedOutputCostUsd: estimate.estimatedOutputCostUsd,
        estimatedTotalCostUsd: estimate.estimatedTotalCostUsd,
        driftPct: estimate.driftPct,
        thresholdStatus: threshold.status,
        utilizationPct: threshold.utilizationPct,
        previousHash,
        createdAt,
        createdBy: actorId,
      });

      const sha256 = sha256Hex(ledgerPayload);

      const record: CostEstimateRecord = {
        id,
        tenantId,
        budgetId: budget.id,
        modelId: estimate.modelId,
        estimatedInputTokens: estimate.estimatedInputTokens,
        expectedOutputTokens: estimate.expectedOutputTokens,
        estimatedTotalTokens: estimate.estimatedTotalTokens,
        actualTokens: estimate.actualTokens,
        estimatedInputCostUsd: estimate.estimatedInputCostUsd,
        estimatedOutputCostUsd: estimate.estimatedOutputCostUsd,
        estimatedTotalCostUsd: estimate.estimatedTotalCostUsd,
        driftPct: estimate.driftPct,
        thresholdStatus: threshold.status,
        utilizationPct: threshold.utilizationPct,
        sha256,
        previousHash,
        createdAt,
        createdBy: actorId,
      };

      this.estimateRepo.append({
        tenantId,
        budgetId: budget.id,
        modelId: record.modelId,
        estimatedTokens:
          record.estimatedInputTokens + record.expectedOutputTokens,
        actualTokens: record.actualTokens ?? record.estimatedInputTokens,
        estimatedCostUsd: String(record.estimatedTotalCostUsd),
        actualCostUsd: String(
          record.actualCostUsd ?? record.estimatedTotalCostUsd,
        ),
        driftPct: String(record.driftPct ?? 0),
        estimateSha256: record.sha256,
      });

      this.emit(`${F44_FEATURE_ID}.estimate.recorded`, tenantId, id, {
        estimateId: id,
        budgetId: budget.id,
        modelId: record.modelId,
        estimatedTotalCostUsd: record.estimatedTotalCostUsd,
        thresholdStatus: record.thresholdStatus,
        sha256: record.sha256,
      });

      return record;
    });
  }

  async listEstimates(
    tenantId: string,
    budgetId: string,
  ): Promise<CostEstimateRecord[]> {
    return this.circuitBreaker.execute(tenantId, async () => {
      const budget = await this.getBudget(tenantId, budgetId);
      if (!budget) {
        return [];
      }
      const rows = await this.estimateRepo.listByBudget(tenantId, budgetId);
      return [...rows].reverse().map((r, i, arr) => ({
        ...(r as unknown as CostEstimateRecord),
        sha256: (r as unknown as { estimateSha256: string }).estimateSha256,
        previousHash:
          i === 0
            ? null
            : (arr[i - 1] as unknown as { estimateSha256: string })
                .estimateSha256,
      }));
    });
  }
}
