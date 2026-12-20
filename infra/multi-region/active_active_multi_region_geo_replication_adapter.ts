import crypto from "node:crypto";
import type { SupportedRegion } from "./active_active_multi_region_geo_replication_schema";

const REGION_RTT_MATRIX_MS: Record<
  SupportedRegion,
  Record<SupportedRegion, number>
> = {
  "us-east-1": {
    "us-east-1": 4,
    "us-west-2": 32,
    "eu-central-1": 48,
    "ap-south-1": 68,
    "ap-northeast-1": 72,
  },
  "us-west-2": {
    "us-east-1": 32,
    "us-west-2": 4,
    "eu-central-1": 62,
    "ap-south-1": 70,
    "ap-northeast-1": 54,
  },
  "eu-central-1": {
    "us-east-1": 48,
    "us-west-2": 62,
    "eu-central-1": 4,
    "ap-south-1": 52,
    "ap-northeast-1": 74,
  },
  "ap-south-1": {
    "us-east-1": 68,
    "us-west-2": 70,
    "eu-central-1": 52,
    "ap-south-1": 4,
    "ap-northeast-1": 46,
  },
  "ap-northeast-1": {
    "us-east-1": 72,
    "us-west-2": 54,
    "eu-central-1": 74,
    "ap-south-1": 46,
    "ap-northeast-1": 4,
  },
};

export interface GeoRouteDecision {
  selectedRegion: SupportedRegion;
  estimatedTtfbMs: number;
  withinSla: boolean;
  failoverUsed: boolean;
}

export function selectNearestHealthyRegion(params: {
  sourceRegion: SupportedRegion;
  candidates: readonly SupportedRegion[];
  unavailableRegion?: SupportedRegion;
  targetTtfbMs?: number;
}): GeoRouteDecision {
  const target = params.targetTtfbMs ?? 80;
  const healthy = params.candidates.filter(
    (r) => r !== params.unavailableRegion,
  );
  const pool = healthy.length > 0 ? healthy : params.candidates;

  let best = pool[0] ?? params.sourceRegion;
  let bestRtt = REGION_RTT_MATRIX_MS[params.sourceRegion][best] ?? 999;
  for (const candidate of pool) {
    const rtt = REGION_RTT_MATRIX_MS[params.sourceRegion][candidate] ?? 999;
    if (rtt < bestRtt) {
      best = candidate;
      bestRtt = rtt;
    }
  }

  return {
    selectedRegion: best,
    estimatedTtfbMs: bestRtt,
    withinSla: bestRtt < target,
    failoverUsed:
      params.unavailableRegion !== undefined &&
      params.candidates.includes(params.unavailableRegion),
  };
}

export function estimateReplicationLagMs(
  source: SupportedRegion,
  target: SupportedRegion,
): number {
  return REGION_RTT_MATRIX_MS[source][target] ?? 75;
}

export function computeReplicationPayloadDigest(payload: unknown): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(payload ?? {}), "utf8")
    .digest("hex");
}
