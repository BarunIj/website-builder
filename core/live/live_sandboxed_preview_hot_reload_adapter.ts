import {
  sha256Checksum,
  validateDagKahn,
} from "../../src/server/prod/runtime_primitives";
import type { LiveSandboxCreateInput } from "./live_sandboxed_preview_hot_reload_schema";

export interface SandboxPolicyEvaluation {
  allowed: boolean;
  evaluationOrder: string[];
  deniedRuleIds: string[];
  auditChainHead: string;
  deterministicFallback: boolean;
}

export interface LiveSandboxAdapter {
  evaluateAndBoot(
    input: LiveSandboxCreateInput,
    previousChainHead: string,
  ): SandboxPolicyEvaluation;
}

export class DefaultLiveSandboxAdapter implements LiveSandboxAdapter {
  evaluateAndBoot(
    input: LiveSandboxCreateInput,
    previousChainHead: string,
  ): SandboxPolicyEvaluation {
    const dag = validateDagKahn(input.rules);
    if (!dag.valid) {
      throw new Error(
        `POLICY_DAG_CYCLE_DETECTED: ${dag.cycleNodes.join(", ")}`,
      );
    }
    if (input.simulateDegraded) {
      throw new Error("OWN13_SANDBOX_POOL_UNAVAILABLE");
    }

    const byId = new Map(input.rules.map((r) => [r.id, r]));
    const deniedRuleIds: string[] = [];
    let chainHead = previousChainHead;

    for (const ruleId of dag.order) {
      const rule = byId.get(ruleId)!;
      if (rule.effect === "deny") {
        deniedRuleIds.push(rule.id);
      }
      chainHead = sha256Checksum({
        prev: chainHead,
        ruleId: rule.id,
        effect: rule.effect,
        target: rule.target,
        pattern: rule.pattern,
        hotReloadHash: input.hotReloadHash,
      });
    }

    return {
      allowed: deniedRuleIds.length === 0,
      evaluationOrder: dag.order,
      deniedRuleIds,
      auditChainHead: chainHead,
      deterministicFallback: false,
    };
  }
}
