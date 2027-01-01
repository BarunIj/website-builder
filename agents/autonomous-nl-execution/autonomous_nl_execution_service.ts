import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderAutonomousNlExecF80 } from "../../src/db/prod_schema";
import {
  type AutonomousExecRunRow,
  DrizzleAutonomousExecRunRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type FeatureRecord,
  type FeatureStateTable,
  OptimisticLockError,
  type ProdDb,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  AUTONOMOUS_NL_EXEC_FEATURE_ID,
  AutonomousNlExecBudgetError,
  AutonomousNlExecHitlRequiredError,
  AutonomousNlExecNotFoundError,
  AutonomousNlExecValidationError,
  type AutonomousPipelineConfig,
  type CreateAutonomousPipelineInput,
  CreateAutonomousPipelineSchema,
  type ExecuteNlToolInput,
  ExecuteNlToolSchema,
  type UpdateAutonomousPipelineInput,
  UpdateAutonomousPipelineSchema,
} from "./autonomous_nl_execution_contracts";

export { OptimisticLockError };

export interface AutonomousExecutionStepOutput {
  run: AutonomousExecRunRow;
  mcpTool: string;
  targetEnv: string;
  rollbackRef: string;
  hitlApproved: boolean;
  greenBuild: boolean;
  estimatedLlmUsd: number;
  runSha256: string;
  latencyMs: number;
}

const SECRET_REGEX =
  /(?:sk-[a-zA-Z0-9]{16,}|AKIA[0-9A-Z]{16}|ghp_[a-zA-Z0-9]{20,})/;

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

export class AutonomousNlExecutionService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly runs: DrizzleAutonomousExecRunRepository;
  private readonly usage: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderAutonomousNlExecF80 as unknown as FeatureStateTable,
    );
    this.runs = new DrizzleAutonomousExecRunRepository(db);
    this.usage = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createPipeline(
    tenantId: string,
    actorId: string,
    rawInput: CreateAutonomousPipelineInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<AutonomousPipelineConfig>; replayed: boolean } {
    const parsed = CreateAutonomousPipelineSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f80_${crypto.randomUUID()}`;
    const payload: AutonomousPipelineConfig = {
      name: parsed.name,
      targetEnv: parsed.targetEnv,
      astSurgicalPatchOnly: parsed.astSurgicalPatchOnly,
      noHardcodedSecrets: parsed.noHardcodedSecrets,
      requireGreenBuildPreDeploy: parsed.requireGreenBuildPreDeploy,
      maxLlmUsdPerBuild: parsed.maxLlmUsdPerBuild,
      requireHitlForProdDeploy: parsed.requireHitlForProdDeploy,
    };
    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: idemKey,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });
    if (!deduplicated) {
      this.usage.record({
        tenantId,
        actorId,
        featureId: AUTONOMOUS_NL_EXEC_FEATURE_ID,
        operation: "create_autonomous_pipeline",
        units: 1,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }
    return {
      record: toFeatureRecord<AutonomousPipelineConfig>(row),
      replayed: deduplicated,
    };
  }

  listPipelines(tenantId: string): FeatureRecord<AutonomousPipelineConfig>[] {
    return this.repo
      .listByTenant(tenantId)
      .map((row) => toFeatureRecord<AutonomousPipelineConfig>(row));
  }

  getPipeline(
    tenantId: string,
    id: string,
  ): FeatureRecord<AutonomousPipelineConfig> {
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      throw new AutonomousNlExecNotFoundError(id);
    }
    return toFeatureRecord<AutonomousPipelineConfig>(row);
  }

  updatePipeline(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateAutonomousPipelineInput,
  ): FeatureRecord<AutonomousPipelineConfig> {
    const parsed = UpdateAutonomousPipelineSchema.parse(rawInput);
    const existing = this.getPipeline(tenantId, id);
    const t0 = performance.now();
    const nextPayload: AutonomousPipelineConfig = {
      ...existing.payload,
      name: parsed.name ?? existing.payload.name,
      targetEnv: parsed.targetEnv ?? existing.payload.targetEnv,
      astSurgicalPatchOnly:
        parsed.astSurgicalPatchOnly ?? existing.payload.astSurgicalPatchOnly,
      noHardcodedSecrets:
        parsed.noHardcodedSecrets ?? existing.payload.noHardcodedSecrets,
      requireGreenBuildPreDeploy:
        parsed.requireGreenBuildPreDeploy ??
        existing.payload.requireGreenBuildPreDeploy,
      maxLlmUsdPerBuild:
        parsed.maxLlmUsdPerBuild ?? existing.payload.maxLlmUsdPerBuild,
      requireHitlForProdDeploy:
        parsed.requireHitlForProdDeploy ??
        existing.payload.requireHitlForProdDeploy,
    };
    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: nextPayload,
      nowMs: this.nowMs(),
    });
    if (!updated) {
      throw new AutonomousNlExecNotFoundError(id);
    }
    this.usage.record({
      tenantId,
      actorId,
      featureId: AUTONOMOUS_NL_EXEC_FEATURE_ID,
      operation: "update_autonomous_pipeline",
      units: 1,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });
    return toFeatureRecord<AutonomousPipelineConfig>(updated);
  }

  deletePipeline(tenantId: string, actorId: string, id: string): boolean {
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });
    if (!deleted) {
      throw new AutonomousNlExecNotFoundError(id);
    }
    this.usage.record({
      tenantId,
      actorId,
      featureId: AUTONOMOUS_NL_EXEC_FEATURE_ID,
      operation: "delete_autonomous_pipeline",
      units: 1,
      latencyMs: 1,
      statusCode: 200,
      nowMs: this.nowMs(),
    });
    return true;
  }

  executeStep(
    tenantId: string,
    actorId: string,
    pipelineId: string,
    rawInput: ExecuteNlToolInput,
  ): AutonomousExecutionStepOutput {
    const pipeline = this.getPipeline(tenantId, pipelineId);
    const parsed = ExecuteNlToolSchema.parse(rawInput);
    const t0 = performance.now();

    if (parsed.estimatedLlmUsd > pipeline.payload.maxLlmUsdPerBuild) {
      throw new AutonomousNlExecBudgetError(
        `Estimated LLM cost $${parsed.estimatedLlmUsd.toFixed(2)} exceeds maxLlmUsdPerBuild $${pipeline.payload.maxLlmUsdPerBuild.toFixed(2)}.`,
      );
    }

    if (pipeline.payload.noHardcodedSecrets) {
      const combined = `${parsed.prompt}\n${parsed.patchPayload ?? ""}`;
      if (SECRET_REGEX.test(combined)) {
        throw new AutonomousNlExecValidationError(
          "Execution blocked: hardcoded secret detected in prompt or patch payload.",
        );
      }
    }

    if (
      pipeline.payload.astSurgicalPatchOnly &&
      parsed.mcpTool === "apply_ast_tagged_patch" &&
      parsed.isFullFileRewrite
    ) {
      throw new AutonomousNlExecValidationError(
        "Execution blocked: astSurgicalPatchOnly prohibits full-file rewrites.",
      );
    }

    if (
      pipeline.payload.requireGreenBuildPreDeploy &&
      parsed.mcpTool === "deploy_cf_or_coolify" &&
      !parsed.greenBuild
    ) {
      throw new AutonomousNlExecValidationError(
        "Execution blocked: deploy_cf_or_coolify requires a green build.",
      );
    }

    const needsHitl =
      pipeline.payload.requireHitlForProdDeploy &&
      pipeline.payload.targetEnv === "prod" &&
      (parsed.mcpTool === "deploy_cf_or_coolify" ||
        parsed.mcpTool === "provision_neon_and_edge");
    if (needsHitl && !parsed.hitlApproved) {
      throw new AutonomousNlExecHitlRequiredError(parsed.mcpTool);
    }

    this.breaker.recordSuccess(tenantId);

    const runSha256 = sha256Hex(
      `${pipelineId}:${parsed.mcpTool}:${parsed.prompt}:${this.nowMs()}`,
    );
    const rollbackRef = `git+neon_${runSha256.slice(0, 8)}`;
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));

    const run = this.runs.record({
      tenantId,
      pipelineId,
      mcpTool: parsed.mcpTool,
      hitlApproved: parsed.hitlApproved,
      greenBuild: parsed.greenBuild,
      estimatedLlmUsd: parsed.estimatedLlmUsd,
      rollbackRef,
      runSha256,
      nowMs: this.nowMs(),
    });

    this.usage.record({
      tenantId,
      actorId,
      featureId: AUTONOMOUS_NL_EXEC_FEATURE_ID,
      operation: `exec_${parsed.mcpTool}`,
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return {
      run,
      mcpTool: parsed.mcpTool,
      targetEnv: pipeline.payload.targetEnv,
      rollbackRef,
      hitlApproved: parsed.hitlApproved,
      greenBuild: parsed.greenBuild,
      estimatedLlmUsd: parsed.estimatedLlmUsd,
      runSha256,
      latencyMs,
    };
  }

  listExecutions(
    tenantId: string,
    pipelineId: string,
    limit = 100,
  ): AutonomousExecRunRow[] {
    this.getPipeline(tenantId, pipelineId);
    return this.runs.listByPipeline(tenantId, pipelineId, limit);
  }
}
