import { z } from "zod";

export const F42_FEATURE_ID = "R36-F42" as const;
export const F42_ROUTE =
  "/api/v2/website_builder/hybrid-webcontainers-local-docker-sandbox-runner" as const;
export const F42_ALIAS = "/f42-hybrid-sandbox-runner" as const;

export const COLD_START_SLA_MS = 3000 as const;

export const SandboxRuntimeSchema = z.enum([
  "docker",
  "podman",
  "webcontainer",
]);
export type SandboxRuntime = z.infer<typeof SandboxRuntimeSchema>;

export const NetworkPolicySchema = z.enum([
  "isolated",
  "loopback-only",
  "air-gapped",
]);
export type NetworkPolicy = z.infer<typeof NetworkPolicySchema>;

export const SandboxLanguageSchema = z.enum([
  "typescript",
  "javascript",
  "python",
  "bash",
  "node",
]);
export type SandboxLanguage = z.infer<typeof SandboxLanguageSchema>;

export const SandboxStatusSchema = z.enum([
  "ready",
  "running",
  "stopped",
  "error",
  "deleted",
]);
export type SandboxStatus = z.infer<typeof SandboxStatusSchema>;

export const SandboxCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  runtime: SandboxRuntimeSchema.default("docker"),
  networkPolicy: NetworkPolicySchema.default("isolated"),
  image: z.string().trim().min(1).max(255).optional(),
  cpuLimit: z.number().positive().max(16).default(2),
  memoryLimitMb: z.number().int().min(128).max(16384).default(1024),
  env: z.record(z.string(), z.string()).default({}),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type SandboxCreateInput = z.infer<typeof SandboxCreateSchema>;

export const SandboxPatchSchema = z.object({
  expectedVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(120).optional(),
  runtime: SandboxRuntimeSchema.optional(),
  networkPolicy: NetworkPolicySchema.optional(),
  image: z.string().trim().min(1).max(255).optional(),
  cpuLimit: z.number().positive().max(16).optional(),
  memoryLimitMb: z.number().int().min(128).max(16384).optional(),
  status: SandboxStatusSchema.optional(),
  env: z.record(z.string(), z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type SandboxPatchInput = z.infer<typeof SandboxPatchSchema>;

export const ExecuteRunSchema = z.object({
  sandboxId: z.string().trim().min(1),
  command: z.string().trim().min(1).max(4096),
  language: SandboxLanguageSchema.default("bash"),
  simulateNoDocker: z.boolean().default(false),
  simulateNoPodman: z.boolean().default(false),
  timeoutMs: z.number().int().min(100).max(60000).default(10000),
  env: z.record(z.string(), z.string()).default({}),
});
export type ExecuteRunInput = z.infer<typeof ExecuteRunSchema>;

export interface SandboxPayload {
  name: string;
  runtime: SandboxRuntime;
  networkPolicy: NetworkPolicy;
  image?: string;
  cpuLimit: number;
  memoryLimitMb: number;
  status: SandboxStatus;
  env: Record<string, string>;
  metadata: Record<string, unknown>;
}
