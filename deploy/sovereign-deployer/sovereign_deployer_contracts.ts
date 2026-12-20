export const SOVEREIGN_DEPLOYER_FEATURE_ID = "R36-F68" as const;

export const DEPLOY_TARGETS = [
  "cloudflare_pages",
  "vercel",
  "fly_io",
  "docker",
] as const;

export type DeployTarget = (typeof DEPLOY_TARGETS)[number];

export type DeployerStatus = "active" | "paused" | "archived" | "deleted";

export interface SovereignDeployerPayload {
  name: string;
  projectSlug: string;
  targetPlatform: DeployTarget;
  region: string;
  requiredEnvKeys: string[];
  adapterHint?: string;
  nodeVersion?: string;
  port?: number;
  buildCommand?: string;
  outputDir?: string;
  lastDeploySha256?: string | null;
  lastDeployAt?: number | null;
}

export interface CreateDeployerInput {
  idempotencyKey: string;
  name: string;
  projectSlug: string;
  targetPlatform: DeployTarget;
  region?: string;
  requiredEnvKeys?: string[];
  nodeVersion?: string;
  port?: number;
  buildCommand?: string;
  outputDir?: string;
  status?: Exclude<DeployerStatus, "deleted">;
}

export interface UpdateDeployerInput {
  name?: string;
  projectSlug?: string;
  targetPlatform?: DeployTarget;
  region?: string;
  requiredEnvKeys?: string[];
  nodeVersion?: string;
  port?: number;
  buildCommand?: string;
  outputDir?: string;
  status?: Exclude<DeployerStatus, "deleted">;
}

export interface TriggerDeployInput {
  providedEnvKeys?: string[];
  targetPlatform?: DeployTarget;
  region?: string;
  releaseTag?: string;
  simulateAdapterFailure?: boolean;
}

export interface TargetAdapterManifest {
  adapterName: "nitro" | "opennext" | "fly_toml" | "dockerfile";
  filename: string;
  content: string;
  runtime: string;
}

export interface TriggerDeployResult {
  deployerId: string;
  runId: string;
  targetPlatform: DeployTarget;
  preflightPassed: boolean;
  missingEnvKeys: string[];
  missingEnvCount: number;
  status: "deployed" | "blocked_preflight" | "fallback_degraded";
  circuitBreakerOpen: boolean;
  fallbackUsed: boolean;
  manifest: TargetAdapterManifest | null;
  deploySha256: string;
  latencyMs: number;
  createdAt: number;
}
