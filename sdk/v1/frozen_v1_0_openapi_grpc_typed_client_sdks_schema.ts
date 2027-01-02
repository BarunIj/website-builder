import { z } from "zod";

export const SdkTargetLanguageSchema = z.enum([
  "typescript",
  "python",
  "go",
  "grpc_proto3",
]);

export const ApiEndpointSpecSchema = z.object({
  operationId: z
    .string()
    .min(2)
    .max(80)
    .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/),
  method: z.enum(["GET", "POST", "PATCH", "DELETE"]),
  path: z.string().min(1).startsWith("/"),
  summary: z.string().min(2).max(200),
  requestFields: z
    .record(z.string(), z.enum(["string", "number", "boolean", "object"]))
    .default({}),
  responseFields: z
    .record(z.string(), z.enum(["string", "number", "boolean", "object"]))
    .default({ id: "string" }),
  requiredScopes: z.array(z.string().min(2)).default(["read:projects"]),
});

export const SdkContractCreateSchema = z.object({
  contractVersion: z
    .string()
    .regex(/^v\d+\.\d+\.\d+$/)
    .default("v1.0.0"),
  serviceName: z
    .string()
    .min(2)
    .max(64)
    .regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/),
  targetLanguages: z
    .array(SdkTargetLanguageSchema)
    .min(1)
    .max(4)
    .default(["typescript", "grpc_proto3"]),
  endpoints: z.array(ApiEndpointSpecSchema).min(1).max(32),
  grantedScopes: z.array(z.string().min(2)).min(1).max(32),
  freezeContract: z.boolean().default(true),
  simulateDegraded: z.boolean().optional(),
});

export const SdkContractPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  grantedScopes: z.array(z.string().min(2)).min(1).max(32).optional(),
  status: z
    .enum(["frozen", "draft", "deprecated", "degraded_fallback"])
    .optional(),
});

export const SdkGenerateRequestSchema = z.object({
  contractVersion: z
    .string()
    .regex(/^v\d+\.\d+\.\d+$/)
    .default("v1.0.0"),
  serviceName: z
    .string()
    .min(2)
    .max(64)
    .regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/),
  targetLanguage: SdkTargetLanguageSchema.default("typescript"),
  endpoints: z.array(ApiEndpointSpecSchema).min(1).max(32),
  grantedScopes: z.array(z.string().min(2)).min(1).max(32),
});

export type SdkTargetLanguage = z.infer<typeof SdkTargetLanguageSchema>;
export type ApiEndpointSpec = z.infer<typeof ApiEndpointSpecSchema>;
export type SdkContractCreateInput = z.infer<typeof SdkContractCreateSchema>;
export type SdkContractPatchInput = z.infer<typeof SdkContractPatchSchema>;
export type SdkGenerateRequestInput = z.infer<typeof SdkGenerateRequestSchema>;
