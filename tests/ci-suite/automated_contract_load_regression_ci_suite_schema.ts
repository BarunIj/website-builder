import { z } from "zod";

export const R36_F15_FEATURE_ID = "R36-F15" as const;
export const R36_F15_CLOUDEVENT_TYPE =
  "com.atelier.r36.automated_contract_load_regression_ci_suite.v1" as const;
export const DEFAULT_MAX_PIPELINE_DURATION_MS = 480_000;

export const HttpMethodSchema = z.enum(["GET", "POST", "PATCH", "DELETE"]);
export type HttpMethod = z.infer<typeof HttpMethodSchema>;

export const OpenApiFieldTypeSchema = z.enum([
  "string",
  "number",
  "boolean",
  "object",
  "array",
]);
export type OpenApiFieldType = z.infer<typeof OpenApiFieldTypeSchema>;

export const OpenApiEndpointContractSchema = z.object({
  method: HttpMethodSchema,
  path: z.string().min(1),
  requiredFields: z.array(z.string().min(1)),
  fieldTypes: z.record(z.string(), OpenApiFieldTypeSchema),
});
export type OpenApiEndpointContract = z.infer<
  typeof OpenApiEndpointContractSchema
>;

export const IdorProbeCaseSchema = z.object({
  actorTenantId: z.string().min(1),
  resourceTenantId: z.string().min(1),
  expectedStatus: z.union([z.literal(403), z.literal(200)]),
  observedStatus: z.number().int(),
});
export type IdorProbeCase = z.infer<typeof IdorProbeCaseSchema>;

export const LoadSampleSchema = z.object({
  endpoint: z.string().min(1),
  latencyMs: z.number().min(0),
  statusCode: z.number().int(),
});
export type LoadSample = z.infer<typeof LoadSampleSchema>;

export const CiSuiteStatusSchema = z.enum([
  "passed",
  "failed",
  "degraded_fallback",
]);
export type CiSuiteStatus = z.infer<typeof CiSuiteStatusSchema>;

export const CiSuiteCreateSchema = z.object({
  suiteName: z.string().min(1),
  baselineContract: z.array(OpenApiEndpointContractSchema),
  candidateContract: z.array(OpenApiEndpointContractSchema),
  idorProbes: z.array(IdorProbeCaseSchema),
  loadSamples: z.array(LoadSampleSchema),
  pipelineDurationMs: z.number().min(0).optional(),
  maxPipelineDurationMs: z
    .number()
    .positive()
    .default(DEFAULT_MAX_PIPELINE_DURATION_MS),
  simulateDegraded: z.boolean().optional(),
});
export type CiSuiteCreateInput = z.input<typeof CiSuiteCreateSchema>;
export type CiSuiteCreateParsed = z.infer<typeof CiSuiteCreateSchema>;

export const CiSuitePatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: CiSuiteStatusSchema.optional(),
});
export type CiSuitePatchInput = z.infer<typeof CiSuitePatchSchema>;

export const SchemaDriftCheckSchema = z.object({
  baselineContract: z.array(OpenApiEndpointContractSchema),
  candidateContract: z.array(OpenApiEndpointContractSchema),
});
export type SchemaDriftCheckInput = z.infer<typeof SchemaDriftCheckSchema>;
