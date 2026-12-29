import { z } from "zod";

export const F43_FEATURE_ID = "R36-F43" as const;
export const F43_ROUTE =
  "/api/v2/website_builder/offline-capable-local-open-weight-app-gen-mode" as const;
export const F43_ALIAS = "/f43-offline-appgen" as const;

export const F43_DEFAULT_SLA_MS = 15_000 as const;
export const F43_CIRCUIT_BREAKER_THRESHOLD = 5 as const;
export const F43_CIRCUIT_BREAKER_COOLDOWN_MS = 30_000 as const;
export const F43_DEFAULT_MODEL = "Qwen2.5-Coder-7B-Instruct" as const;

export const LocalBackendEnum = z.enum(["vllm", "mlx", "ollama"]);
export type LocalBackend = z.infer<typeof LocalBackendEnum>;

export const OfflineProfileStatusEnum = z.enum(["active", "paused", "deleted"]);
export type OfflineProfileStatus = z.infer<typeof OfflineProfileStatusEnum>;

export const SchemaFieldTypeEnum = z.enum([
  "string",
  "number",
  "boolean",
  "array",
  "object",
  "date",
]);
export type SchemaFieldType = z.infer<typeof SchemaFieldTypeEnum>;

export const SchemaFieldSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, "Field name must be a valid identifier"),
  type: SchemaFieldTypeEnum,
  required: z.boolean().default(true),
  description: z.string().max(240).optional(),
  defaultValue: z.unknown().optional(),
});
export type SchemaField = z.infer<typeof SchemaFieldSchema>;

export const OfflineProfileCreateSchema = z.object({
  name: z.string().min(1).max(120),
  backend: LocalBackendEnum,
  modelName: z.string().min(1).max(120).default(F43_DEFAULT_MODEL),
  endpointUrl: z.string().url().default("http://127.0.0.1:8000/v1"),
  quantization: z.string().min(1).max(32).default("Q4_K_M"),
  contextWindow: z.number().int().min(1024).max(131072).default(8192),
  maxTokens: z.number().int().min(128).max(16384).default(2048),
  temperature: z.number().min(0).max(1).default(0),
  airGapStrict: z.boolean().default(true),
  allowNetworkEgress: z.boolean().default(false),
  slaMs: z.number().int().min(500).max(60_000).default(F43_DEFAULT_SLA_MS),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type OfflineProfileCreateInput = z.infer<
  typeof OfflineProfileCreateSchema
>;

export const OfflineProfilePatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().min(1).max(120).optional(),
  backend: LocalBackendEnum.optional(),
  modelName: z.string().min(1).max(120).optional(),
  endpointUrl: z.string().url().optional(),
  quantization: z.string().min(1).max(32).optional(),
  contextWindow: z.number().int().min(1024).max(131072).optional(),
  maxTokens: z.number().int().min(128).max(16384).optional(),
  temperature: z.number().min(0).max(1).optional(),
  airGapStrict: z.boolean().optional(),
  allowNetworkEgress: z.boolean().optional(),
  slaMs: z.number().int().min(500).max(60_000).optional(),
  status: z.enum(["active", "paused"]).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type OfflineProfilePatchInput = z.infer<
  typeof OfflineProfilePatchSchema
>;

export const GenerateComponentSchema = z.object({
  profileId: z.string().min(1),
  prompt: z.string().min(1).max(4000),
  componentName: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[A-Z][A-Za-z0-9]*$/, "componentName must be PascalCase"),
  schemaFields: z.array(SchemaFieldSchema).min(1).max(50),
  allowNetworkEgress: z.boolean().default(false),
});
export type GenerateComponentInput = z.infer<typeof GenerateComponentSchema>;

export const OfflineProfileRecordSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  name: z.string(),
  backend: LocalBackendEnum,
  modelName: z.string(),
  endpointUrl: z.string(),
  quantization: z.string(),
  contextWindow: z.number().int(),
  maxTokens: z.number().int(),
  temperature: z.number(),
  airGapStrict: z.boolean(),
  allowNetworkEgress: z.boolean(),
  slaMs: z.number().int(),
  status: OfflineProfileStatusEnum,
  version: z.number().int().min(1),
  idempotencyKey: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()),
  createdBy: z.string(),
  updatedBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable().optional(),
});
export type OfflineProfileRecord = z.infer<typeof OfflineProfileRecordSchema>;

export const OfflineGenRunRecordSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  profileId: z.string(),
  actorId: z.string(),
  backend: LocalBackendEnum,
  modelName: z.string(),
  componentName: z.string(),
  promptText: z.string(),
  compiledPrompt: z.string(),
  promptSha256: z.string().length(64),
  outputCode: z.string(),
  outputSha256: z.string().length(64),
  schemaValid: z.boolean(),
  airGapPassed: z.boolean(),
  latencyMs: z.number().nonnegative(),
  slaMs: z.number().int().positive(),
  withinSla: z.boolean(),
  status: z.enum(["succeeded", "failed", "blocked"]),
  errorMessage: z.string().nullable().optional(),
  cloudEventId: z.string(),
  createdAt: z.string(),
});
export type OfflineGenRunRecord = z.infer<typeof OfflineGenRunRecordSchema>;
