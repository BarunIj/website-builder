import { describe, expect, it } from "vitest";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";
import {
  AutonomousNlExecBudgetError,
  AutonomousNlExecHitlRequiredError,
  AutonomousNlExecNotFoundError,
  AutonomousNlExecValidationError,
} from "./autonomous_nl_execution_contracts";
import {
  AutonomousNlExecutionService,
  OptimisticLockError,
} from "./autonomous_nl_execution_service";

function makeSvc() {
  const db = createProdSqliteDb(":memory:");
  let clock = 1_700_000_000_000;
  return new AutonomousNlExecutionService(db, () => {
    clock += 10;
    return clock;
  });
}

describe("R36-F80 AutonomousNlExecutionService", () => {
  it("executes guarded dyad-mcp steps with deterministic Git+Neon rollback ref", () => {
    const svc = makeSvc();
    const { record } = svc.createPipeline(
      "tenant-a",
      "actor-1",
      {
        name: "Prod SaaS Pipeline",
        targetEnv: "prod",
        astSurgicalPatchOnly: true,
        noHardcodedSecrets: true,
        requireGreenBuildPreDeploy: true,
        maxLlmUsdPerBuild: 1.5,
        requireHitlForProdDeploy: true,
      },
      "idem-f80-1",
    );
    expect(
      svc.createPipeline(
        "tenant-a",
        "actor-1",
        {
          name: "Prod SaaS Pipeline",
          targetEnv: "prod",
          astSurgicalPatchOnly: true,
          noHardcodedSecrets: true,
          requireGreenBuildPreDeploy: true,
          maxLlmUsdPerBuild: 1.5,
          requireHitlForProdDeploy: true,
        },
        "idem-f80-1",
      ).replayed,
    ).toBe(true);

    const res = svc.executeStep("tenant-a", "actor-1", record.id, {
      prompt: "Deploy green SaaS booking portal to Cloudflare",
      mcpTool: "deploy_cf_or_coolify",
      estimatedLlmUsd: 0.08,
      greenBuild: true,
      hitlApproved: true,
      isFullFileRewrite: false,
    });
    expect(res.rollbackRef).toMatch(/^git\+neon_[a-f0-9]{8}$/);
    expect(res.runSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(svc.listExecutions("tenant-a", record.id)).toHaveLength(1);
  });

  it("enforces budget cap, secret scan, surgical AST patch, green build, and HITL gates", () => {
    const svc = makeSvc();
    const { record } = svc.createPipeline("tenant-a", "actor-1", {
      name: "Guarded Prod Pipeline",
      targetEnv: "prod",
      astSurgicalPatchOnly: true,
      noHardcodedSecrets: true,
      requireGreenBuildPreDeploy: true,
      maxLlmUsdPerBuild: 1.5,
      requireHitlForProdDeploy: true,
    });

    expect(() =>
      svc.executeStep("tenant-a", "actor-1", record.id, {
        prompt: "Over budget",
        mcpTool: "scaffold_fullstack_app",
        estimatedLlmUsd: 2.5,
        greenBuild: true,
        hitlApproved: false,
        isFullFileRewrite: false,
      }),
    ).toThrow(AutonomousNlExecBudgetError);

    expect(() =>
      svc.executeStep("tenant-a", "actor-1", record.id, {
        prompt: "Use key sk-1234567890abcdefghijklmnop",
        mcpTool: "scaffold_fullstack_app",
        estimatedLlmUsd: 0.05,
        greenBuild: true,
        hitlApproved: false,
        isFullFileRewrite: false,
      }),
    ).toThrow(AutonomousNlExecValidationError);

    expect(() =>
      svc.executeStep("tenant-a", "actor-1", record.id, {
        prompt: "Rewrite whole file",
        mcpTool: "apply_ast_tagged_patch",
        estimatedLlmUsd: 0.05,
        greenBuild: true,
        hitlApproved: false,
        isFullFileRewrite: true,
      }),
    ).toThrow(AutonomousNlExecValidationError);

    expect(() =>
      svc.executeStep("tenant-a", "actor-1", record.id, {
        prompt: "Deploy broken build",
        mcpTool: "deploy_cf_or_coolify",
        estimatedLlmUsd: 0.05,
        greenBuild: false,
        hitlApproved: true,
        isFullFileRewrite: false,
      }),
    ).toThrow(AutonomousNlExecValidationError);

    expect(() =>
      svc.executeStep("tenant-a", "actor-1", record.id, {
        prompt: "Prod deploy without approval",
        mcpTool: "deploy_cf_or_coolify",
        estimatedLlmUsd: 0.05,
        greenBuild: true,
        hitlApproved: false,
        isFullFileRewrite: false,
      }),
    ).toThrow(AutonomousNlExecHitlRequiredError);
  });

  it("enforces tenant isolation, optimistic locking, and soft delete", () => {
    const svc = makeSvc();
    const { record } = svc.createPipeline("tenant-a", "actor-1", {
      name: "Tenant A Pipeline",
      targetEnv: "staging",
      astSurgicalPatchOnly: true,
      noHardcodedSecrets: true,
      requireGreenBuildPreDeploy: true,
      maxLlmUsdPerBuild: 1.5,
      requireHitlForProdDeploy: true,
    });
    expect(() => svc.getPipeline("tenant-b", record.id)).toThrow(
      AutonomousNlExecNotFoundError,
    );
    expect(() =>
      svc.updatePipeline("tenant-a", "actor-1", record.id, {
        name: "Stale",
        expectedVersion: 9,
      }),
    ).toThrow(OptimisticLockError);
    expect(
      svc.updatePipeline("tenant-a", "actor-1", record.id, {
        name: "Updated Pipeline",
        expectedVersion: 1,
      }).version,
    ).toBe(2);
    expect(svc.deletePipeline("tenant-a", "actor-1", record.id)).toBe(true);
    expect(() => svc.getPipeline("tenant-a", record.id)).toThrow(
      AutonomousNlExecNotFoundError,
    );
  });
});
