import { z } from "zod";

export const FEATURE_ID_F75 = "R36-F75" as const;

export const McpToolNameSchema = z.enum([
  "scaffold_app",
  "preview_artifact",
  "release_sandbox",
  "list_sandboxes",
]);

export const AppBuilderMcpStatusSchema = z.enum([
  "active",
  "paused",
  "archived",
]);

export const CreateAppBuilderMcpSchema = z.object({
  name: z.string().trim().min(1).max(160),
  maxConcurrentSandboxes: z.number().int().min(1).max(3).default(3),
  previewBaseUrl: z.string().url().default("https://preview.sandbox.local"),
  allowedAgentPrefixes: z
    .array(z.string().trim().min(1).max(64))
    .min(1)
    .max(20)
    .default(["r08-", "r11-", "p3-", "p5-"]),
  slaTargetMs: z.number().int().min(100).max(5000).default(5000),
});

export const UpdateAppBuilderMcpSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  maxConcurrentSandboxes: z.number().int().min(1).max(3).optional(),
  previewBaseUrl: z.string().url().optional(),
  allowedAgentPrefixes: z
    .array(z.string().trim().min(1).max(64))
    .min(1)
    .max(20)
    .optional(),
  slaTargetMs: z.number().int().min(100).max(5000).optional(),
  status: AppBuilderMcpStatusSchema.optional(),
  expectedVersion: z.number().int().positive(),
});

export const InvokeMcpToolSchema = z.object({
  toolName: McpToolNameSchema,
  agentId: z.string().trim().min(1).max(128),
  templateName: z.string().trim().min(1).max(128).optional(),
  sandboxId: z.string().trim().min(1).max(128).optional(),
  prompt: z.string().trim().min(1).max(4000).optional(),
});

export type McpToolName = z.infer<typeof McpToolNameSchema>;
export type AppBuilderMcpStatus = z.infer<typeof AppBuilderMcpStatusSchema>;
export type CreateAppBuilderMcpInput = z.infer<
  typeof CreateAppBuilderMcpSchema
>;
export type UpdateAppBuilderMcpInput = z.infer<
  typeof UpdateAppBuilderMcpSchema
>;
export type InvokeMcpToolInput = z.infer<typeof InvokeMcpToolSchema>;

export interface ActiveSandbox {
  sandboxId: string;
  agentId: string;
  templateName: string;
  previewUrl: string;
  workspacePath: string;
  signatureToken: string;
  createdAt: number;
}

export interface AppBuilderMcpPayload {
  name: string;
  maxConcurrentSandboxes: number;
  previewBaseUrl: string;
  allowedAgentPrefixes: string[];
  slaTargetMs: number;
  activeSandboxes: ActiveSandbox[];
  lastInvokedAt: number | null;
}

export interface McpInvocationResult {
  invocationId: string;
  serverId: string;
  toolName: McpToolName;
  agentId: string;
  activeSandboxes: number;
  maxConcurrentSandboxes: number;
  latencyMs: number;
  withinSla: boolean;
  resultSha256: string;
  sandbox?: ActiveSandbox;
  sandboxes?: ActiveSandbox[];
  releasedSandboxId?: string;
  previewUrl?: string;
  serverVersion: number;
}

export class AppBuilderMcpNotFoundError extends Error {
  readonly code = "APP_BUILDER_MCP_NOT_FOUND" as const;
  readonly statusCode = 404 as const;

  constructor(message = "App-builder MCP server or sandbox not found.") {
    super(message);
    this.name = "AppBuilderMcpNotFoundError";
  }
}

export class SandboxQuotaExceededError extends Error {
  readonly code = "SANDBOX_QUOTA_EXCEEDED" as const;
  readonly statusCode = 429 as const;

  constructor(
    public readonly activeCount: number,
    public readonly maxConcurrentSandboxes: number,
  ) {
    super(
      `Sandbox quota exceeded: ${activeCount}/${maxConcurrentSandboxes} active sandboxes.`,
    );
    this.name = "SandboxQuotaExceededError";
  }
}

export class AgentAccessDeniedError extends Error {
  readonly code = "AGENT_ACCESS_DENIED" as const;
  readonly statusCode = 403 as const;

  constructor(public readonly agentId: string) {
    super(`Agent "${agentId}" is not authorized to invoke this MCP server.`);
    this.name = "AgentAccessDeniedError";
  }
}
