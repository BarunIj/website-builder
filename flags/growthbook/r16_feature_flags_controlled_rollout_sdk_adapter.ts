import crypto from "node:crypto";
import type {
  FeatureFlagConfig,
  TargetingRule,
} from "./r16_feature_flags_controlled_rollout_sdk_schema";

export interface FlagEvaluationContext {
  tenantId: string;
  subjectKey: string;
  attributes?: Record<string, string | number | boolean>;
}

export interface FlagEvaluationDecision {
  variant: string;
  bucket: number;
  ruleMatched: string;
  evaluationLatencyMs: number;
}

/**
 * Deterministic sticky bucketing using Node crypto SHA-256.
 * Returns an integer in [0, 9999] representing basis points.
 */
export function computeStickyBucketBps(
  tenantId: string,
  flagKey: string,
  subjectKey: string,
): number {
  return (
    crypto
      .createHash("sha256")
      .update(`${tenantId}:${flagKey}:${subjectKey}`)
      .digest()
      .readUInt32BE(0) % 10000
  );
}

function matchesTargetingRule(
  rule: TargetingRule,
  attributes: Record<string, string | number | boolean> | undefined,
): boolean {
  if (!attributes) return false;
  const rawValue = attributes[rule.attribute];
  if (rawValue === undefined || rawValue === null) return false;
  const candidate = String(rawValue);

  switch (rule.operator) {
    case "eq":
      return rule.values.length > 0 && candidate === rule.values[0];
    case "in":
      return rule.values.includes(candidate);
    case "prefix":
      return rule.values.some((prefix) => candidate.startsWith(prefix));
  }
}

function elapsedMs(startNs: number): number {
  const delta = performance.now() - startNs;
  return Number(Math.max(0, delta).toFixed(4));
}

export function evaluateFlagDecision(
  config: FeatureFlagConfig,
  context: FlagEvaluationContext,
): FlagEvaluationDecision {
  const startMs = performance.now();
  const bucket = computeStickyBucketBps(
    context.tenantId,
    config.flagKey,
    context.subjectKey,
  );

  if (config.killSwitch) {
    return {
      variant: config.defaultVariant,
      bucket,
      ruleMatched: "kill_switch",
      evaluationLatencyMs: elapsedMs(startMs),
    };
  }

  for (const rule of config.targetingRules) {
    if (matchesTargetingRule(rule, context.attributes)) {
      return {
        variant: rule.forceVariant,
        bucket,
        ruleMatched: `rule:${rule.id}`,
        evaluationLatencyMs: elapsedMs(startMs),
      };
    }
  }

  let cumulativeBps = 0;
  for (const variant of config.variants) {
    cumulativeBps += variant.weightBps;
    if (bucket < cumulativeBps) {
      return {
        variant: variant.name,
        bucket,
        ruleMatched: `bucket:${variant.name}`,
        evaluationLatencyMs: elapsedMs(startMs),
      };
    }
  }

  return {
    variant: config.defaultVariant,
    bucket,
    ruleMatched: "default_fallback",
    evaluationLatencyMs: elapsedMs(startMs),
  };
}
