import { z } from "zod";

export const OPEN_AI_ROUTER_CONTRACT = "contracts.ai.router.openai.v1" as const;

export const R38AiRouterDlpTaskTypeSchema = z.enum([
  "codegen",
  "refactor",
  "review",
  "chat",
]);

export const R38AiRouterDlpModeSchema = z.enum(["redact", "block"]);

export const R38AiRouterDlpStatusSchema = z.enum([
  "routed",
  "dlp_blocked",
  "degraded_fallback",
]);

export const OpenAiChatRoleSchema = z.enum(["system", "user", "assistant"]);

export const OpenAiChatMessageSchema = z
  .object({
    role: OpenAiChatRoleSchema,
    content: z.string().min(1).max(32_000),
  })
  .strict();

export const R38AiRouterDlpCreateSchema = z
  .object({
    prompt: z.string().min(1).max(32_000).optional(),
    messages: z.array(OpenAiChatMessageSchema).min(1).max(128).optional(),
    model: z.string().min(1).max(128).default("auto"),
    taskType: R38AiRouterDlpTaskTypeSchema.default("codegen"),
    maxCostUsd: z.number().positive().max(10).default(0.15),
    maxLatencyMs: z.number().int().min(100).max(60_000).default(5000),
    dlpMode: R38AiRouterDlpModeSchema.default("redact"),
    qualityWeight: z.number().min(0).max(1).default(0.65),
    costWeight: z.number().min(0).max(1).default(0.2),
    latencyWeight: z.number().min(0).max(1).default(0.15),
    simulateDegraded: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      (typeof data.prompt === "string" && data.prompt.trim().length > 0) ||
      (Array.isArray(data.messages) && data.messages.length > 0),
    {
      message: "Either prompt or messages must be provided",
      path: ["prompt"],
    },
  );

export const R38AiRouterDlpPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: R38AiRouterDlpStatusSchema.optional(),
  dlpMode: R38AiRouterDlpModeSchema.optional(),
});

export type R38AiRouterDlpTaskType = z.infer<
  typeof R38AiRouterDlpTaskTypeSchema
>;
export type R38AiRouterDlpMode = z.infer<typeof R38AiRouterDlpModeSchema>;
export type R38AiRouterDlpStatus = z.infer<typeof R38AiRouterDlpStatusSchema>;
export type OpenAiChatRole = z.infer<typeof OpenAiChatRoleSchema>;
export type OpenAiChatMessage = z.infer<typeof OpenAiChatMessageSchema>;
export type R38AiRouterDlpCreateInput = z.input<
  typeof R38AiRouterDlpCreateSchema
>;
export type R38AiRouterDlpCreateParsed = z.infer<
  typeof R38AiRouterDlpCreateSchema
>;
export type R38AiRouterDlpPatchInput = z.infer<
  typeof R38AiRouterDlpPatchSchema
>;

export type OpenAiFinishReason = "stop" | "content_filter" | "error";

export type R38DlpAction = "pass" | "redacted" | "blocked";

export interface OpenAiChatCompletionChoice {
  index: number;
  message: {
    role: "assistant";
    content: string;
  };
  finish_reason: OpenAiFinishReason;
}

export interface OpenAiChatCompletionUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface OpenAiChatCompletionEnvelope {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: [OpenAiChatCompletionChoice];
  usage: OpenAiChatCompletionUsage;
  x_r38_contract: typeof OPEN_AI_ROUTER_CONTRACT;
  x_r38_selected_model: string | null;
  x_r38_dlp_action: R38DlpAction;
  x_r38_pareto_frontier: string[];
  x_r38_overhead_ms: number;
  x_r38_fallback_chain?: string[];
  x_r38_degraded?: boolean;
  x_r38_row_id?: string;
}
