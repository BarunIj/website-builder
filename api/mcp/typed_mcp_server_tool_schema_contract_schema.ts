import { z } from "zod";

export const R36_F12_FEATURE_ID = "R36-F12" as const;
export const R36_F12_OWNER_ID = "OWN-20" as const;
export const R36_F12_CONTRACT_ID = "contracts.mcp.gateway.v1" as const;
export const R36_F12_EVENT_TYPE =
  "com.atelier.r36.typed_mcp_server_tool_schema_contract.v1" as const;
export const R36_F12_EVENT_SOURCE = "urn:atelier:r36:mcp:gateway" as const;

export const JsonSchemaPropertyTypeSchema = z.enum([
  "string",
  "number",
  "integer",
  "boolean",
  "array",
  "object",
]);

export const JsonSchemaPropertySchema = z.object({
  type: JsonSchemaPropertyTypeSchema,
  required: z.boolean().optional(),
  enum: z.array(z.unknown()).optional(),
  minLength: z.number().int().min(0).optional(),
  maxLength: z.number().int().min(0).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  pattern: z.string().min(1).optional(),
  description: z.string().optional(),
});

export const McpToolRiskLevelSchema = z.enum([
  "read_only",
  "mutating",
  "privileged",
]);

export const McpToolInputSchemaSchema = z.object({
  type: z.literal("object"),
  properties: z.record(z.string(), JsonSchemaPropertySchema),
  required: z.array(z.string()).optional(),
  additionalProperties: z.boolean().optional(),
});

export const McpToolDefinitionSchema = z.object({
  name: z.string().min(1).max(128),
  description: z.string().min(1).max(2048),
  riskLevel: McpToolRiskLevelSchema,
  requiresApproval: z.boolean().optional(),
  inputSchema: McpToolInputSchemaSchema,
});

export const McpInvokeStatusSchema = z.enum([
  "pending_approval",
  "approved",
  "rejected",
  "executed",
  "degraded_fallback",
]);

export const McpApprovalDecisionSchema = z.enum(["approve", "reject"]);

export const McpInvokeCreateSchema = z.object({
  tool: McpToolDefinitionSchema,
  arguments: z.record(z.string(), z.unknown()),
  capabilityToken: z.string().min(1).optional(),
  simulateDegraded: z.boolean().optional(),
});

export const McpInvokePatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: McpInvokeStatusSchema.optional(),
  approvalDecision: McpApprovalDecisionSchema.optional(),
  approverNotes: z.string().max(2048).optional(),
});

export const McpApproveRequestSchema = z.object({
  expectedVersion: z.number().int().min(1),
  decision: McpApprovalDecisionSchema,
  reason: z.string().max(2048).optional(),
});

export type JsonSchemaPropertyType = z.infer<
  typeof JsonSchemaPropertyTypeSchema
>;
export type JsonSchemaProperty = z.infer<typeof JsonSchemaPropertySchema>;
export type McpToolRiskLevel = z.infer<typeof McpToolRiskLevelSchema>;
export type McpToolInputSchema = z.infer<typeof McpToolInputSchemaSchema>;
export type McpToolDefinition = z.infer<typeof McpToolDefinitionSchema>;
export type McpInvokeStatus = z.infer<typeof McpInvokeStatusSchema>;
export type McpApprovalDecision = z.infer<typeof McpApprovalDecisionSchema>;
export type McpInvokeCreateInput = z.infer<typeof McpInvokeCreateSchema>;
export type McpInvokePatchInput = z.infer<typeof McpInvokePatchSchema>;
export type McpApproveRequestInput = z.infer<typeof McpApproveRequestSchema>;
