import { z } from "zod";

export const SQL_IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;

export const AdminQueryOperationSchema = z.enum([
  "select",
  "insert",
  "update",
  "delete",
]);
export type AdminQueryOperation = z.infer<typeof AdminQueryOperationSchema>;

export const AdminActorRoleSchema = z.enum(["viewer", "editor", "admin"]);
export type AdminActorRole = z.infer<typeof AdminActorRoleSchema>;

export const AdminEnvironmentSchema = z.enum(["dev", "staging", "prod"]);
export type AdminEnvironment = z.infer<typeof AdminEnvironmentSchema>;

export const SqlScalarSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);
export type SqlScalar = z.infer<typeof SqlScalarSchema>;

export const SqlIdentifierSchema = z
  .string()
  .regex(
    SQL_IDENTIFIER_REGEX,
    "Identifier must match /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/",
  );

export const CreateAdminDrawerSchema = z.object({
  name: z.string().trim().min(1).max(160),
  idempotencyKey: z.string().trim().min(1).max(160),
  allowedTables: z.array(SqlIdentifierSchema).min(1).max(100),
  environment: AdminEnvironmentSchema.default("dev"),
  description: z.string().max(1000).optional(),
  maxLimit: z.number().int().min(1).max(200).default(200),
  readOnly: z.boolean().default(false),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type CreateAdminDrawerInput = z.infer<typeof CreateAdminDrawerSchema>;

export const UpdateAdminDrawerSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().trim().min(1).max(160).optional(),
  allowedTables: z.array(SqlIdentifierSchema).min(1).max(100).optional(),
  environment: AdminEnvironmentSchema.optional(),
  status: z.enum(["active", "paused", "archived"]).optional(),
  description: z.string().max(1000).optional(),
  maxLimit: z.number().int().min(1).max(200).optional(),
  readOnly: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type UpdateAdminDrawerInput = z.infer<typeof UpdateAdminDrawerSchema>;

export const ExecuteNlQuerySchema = z.object({
  naturalQuery: z.string().min(1).max(4000),
  targetTable: z.string().min(1).max(128),
  operation: AdminQueryOperationSchema.default("select"),
  filters: z.record(z.string(), SqlScalarSchema).default({}),
  values: z.record(z.string(), SqlScalarSchema).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  actorRole: AdminActorRoleSchema.default("editor"),
  environment: AdminEnvironmentSchema.default("dev"),
});
export type ExecuteNlQueryInput = z.infer<typeof ExecuteNlQuerySchema>;

export interface AdminDrawerPayload {
  name: string;
  allowedTables: string[];
  environment: AdminEnvironment;
  description?: string;
  maxLimit: number;
  readOnly: boolean;
  metadata?: Record<string, unknown>;
}

export interface CompiledSqlQuery {
  sql: string;
  params: SqlScalar[];
  parameterized: true;
}

export interface ExecuteNlQueryResult extends CompiledSqlQuery {
  drawerId: string;
  targetTable: string;
  operation: AdminQueryOperation;
  querySha256: string;
  rowsAffected: number;
  latencyMs: number;
  queryId: string;
}
