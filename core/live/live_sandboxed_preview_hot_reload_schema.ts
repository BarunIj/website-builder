import { z } from "zod";

export const PolicyRuleNodeSchema = z.object({
  id: z.string().min(1).max(128),
  dependsOn: z.array(z.string().min(1).max(128)).default([]),
  effect: z.enum(["allow", "deny"]),
  target: z.enum(["egress", "filesystem", "csp", "hot_reload"]),
  pattern: z.string().min(1).max(256),
});

export const LiveSandboxCreateSchema = z.object({
  appId: z.string().min(1).max(128),
  previewPort: z.number().int().min(1024).max(65535),
  hotReloadHash: z.string().min(8).max(128),
  cspPolicy: z.string().min(10).max(1024).default("default-src 'self'"),
  rules: z.array(PolicyRuleNodeSchema).min(1).max(64),
  simulateDegraded: z.boolean().optional(),
});

export type LiveSandboxCreateInput = z.infer<typeof LiveSandboxCreateSchema>;

export const LiveSandboxPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z
    .enum([
      "verified_running",
      "planned",
      "policy_denied",
      "reloading",
      "degraded_fallback",
    ])
    .optional(),
  hotReloadHash: z.string().min(8).max(128).optional(),
  cspPolicy: z.string().min(10).max(1024).optional(),
});

export type LiveSandboxPatchInput = z.infer<typeof LiveSandboxPatchSchema>;
