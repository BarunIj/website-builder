import { z } from "zod";
import { openApiRequests, pactRequests } from "./contract_documents";

export const R36_F15_FEATURE_ID = "R36-F15" as const;
export const R36_F15_CLOUDEVENT_TYPE =
  "com.atelier.r36.automated_contract_load_regression_ci_suite.v1" as const;
export const DEFAULT_MAX_PIPELINE_DURATION_MS = 480_000;

const name = z.string().trim().min(1).max(256);
const field = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (v) =>
      v === v.trim() && !["__proto__", "constructor", "prototype"].includes(v),
  );
const status = z.number().int().min(100).max(599);
export const HttpMethodSchema = z.enum([
  "GET",
  "HEAD",
  "OPTIONS",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);
export type HttpMethod = z.infer<typeof HttpMethodSchema>;
export const OpenApiFieldTypeSchema = z.enum([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
]);
export type OpenApiFieldType = z.infer<typeof OpenApiFieldTypeSchema>;
export const OpenApiEndpointContractSchema = z
  .strictObject({
    method: HttpMethodSchema,
    path: name.regex(/^\/[^\s?#]*$/),
    bodyRequired: z.boolean().optional(),
    requiredFields: z.array(field).max(256),
    fieldTypes: z.record(field, OpenApiFieldTypeSchema),
  })
  .refine(
    (ep) =>
      Object.keys(ep.fieldTypes).length <= 256 &&
      new Set(ep.requiredFields).size === ep.requiredFields.length &&
      ep.requiredFields.every((k) => Object.hasOwn(ep.fieldTypes, k)),
    "Every required field must be unique and typed",
  );
export type OpenApiEndpointContract = z.infer<
  typeof OpenApiEndpointContractSchema
>;
const manifest = z.array(OpenApiEndpointContractSchema).max(512);
const endpoints = z
  .union([manifest, openApiRequests, pactRequests])
  .pipe(manifest)
  .refine(
    (rows) =>
      new Set(rows.map((r) => r.method + " " + r.path)).size === rows.length,
    "Duplicate endpoint",
  );
export const IdorProbeCaseSchema = z
  .strictObject({
    actorTenantId: name,
    resourceTenantId: name,
    expectedStatus: z.union([z.literal(403), z.literal(200)]),
    observedStatus: status,
  })
  .refine(
    (p) =>
      p.expectedStatus === (p.actorTenantId === p.resourceTenantId ? 200 : 403),
    "Expected response contradicts tenant ownership",
  );
export type IdorProbeCase = z.infer<typeof IdorProbeCaseSchema>;
export const LoadSampleSchema = z.strictObject({
  endpoint: name,
  latencyMs: z.number().finite().min(0),
  statusCode: status,
});
export type LoadSample = z.infer<typeof LoadSampleSchema>;
export const CiSuiteStatusSchema = z.enum([
  "passed",
  "failed",
  "degraded_fallback",
]);
export type CiSuiteStatus = z.infer<typeof CiSuiteStatusSchema>;
export const SchemaDriftCheckSchema = z.strictObject({
  baselineContract: endpoints.refine((v) => v.length > 0, "Missing baseline"),
  candidateContract: endpoints,
});
export type SchemaDriftCheckInput = z.infer<typeof SchemaDriftCheckSchema>;
export const CiSuiteCreateSchema = SchemaDriftCheckSchema.extend({
  suiteName: name,
  idorProbes: z.array(IdorProbeCaseSchema).max(4096),
  loadSamples: z.array(LoadSampleSchema).max(8192),
  pipelineDurationMs: z.number().finite().nonnegative().optional(),
  maxPipelineDurationMs: z
    .number()
    .positive()
    .max(DEFAULT_MAX_PIPELINE_DURATION_MS)
    .default(DEFAULT_MAX_PIPELINE_DURATION_MS),
});
export type CiSuiteCreateInput = z.input<typeof CiSuiteCreateSchema>;
export type CiSuiteCreateParsed = z.infer<typeof CiSuiteCreateSchema>;
// A human may invalidate an observation but never promote it to passed.
export const CiSuitePatchSchema = z.strictObject({
  expectedVersion: z.number().int().positive(),
  status: z.literal("failed").optional(),
});
export type CiSuitePatchInput = z.infer<typeof CiSuitePatchSchema>;
