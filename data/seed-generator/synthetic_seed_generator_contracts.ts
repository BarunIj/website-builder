import { z } from "zod";

export const SeedDomainSchema = z.enum([
  "saas_dashboard",
  "ecommerce",
  "crm",
  "fintech",
  "analytics",
]);

export const ColumnSpecSchema = z.object({
  name: z
    .string()
    .trim()
    .regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/, "Invalid SQL column identifier"),
  type: z.enum(["text", "integer", "real", "boolean", "email", "uuid"]),
});

export const CreateSeedGeneratorSchema = z.object({
  name: z.string().trim().min(1).max(120),
  domain: SeedDomainSchema.default("saas_dashboard"),
  targetTable: z
    .string()
    .trim()
    .regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/, "Invalid SQL table identifier")
    .default("demo_accounts"),
  rowCountDefault: z.number().int().min(1).max(500).default(25),
  enforceZeroPii: z.boolean().default(true),
  introspectDrizzleOnMismatch: z.boolean().default(true),
});

export type CreateSeedGeneratorInput = z.input<
  typeof CreateSeedGeneratorSchema
>;

export interface SeedGeneratorPayload {
  name: string;
  domain: z.infer<typeof SeedDomainSchema>;
  targetTable: string;
  rowCountDefault: number;
  enforceZeroPii: boolean;
  introspectDrizzleOnMismatch: boolean;
}

export const UpdateSeedGeneratorSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().trim().min(1).max(120).optional(),
  domain: SeedDomainSchema.optional(),
  targetTable: z
    .string()
    .trim()
    .regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/)
    .optional(),
  rowCountDefault: z.number().int().min(1).max(500).optional(),
  enforceZeroPii: z.boolean().optional(),
  introspectDrizzleOnMismatch: z.boolean().optional(),
  status: z.enum(["active", "paused", "archived"]).optional(),
});

export type UpdateSeedGeneratorInput = z.input<
  typeof UpdateSeedGeneratorSchema
>;

export const RunSeedGeneratorSchema = z.object({
  rowCount: z.number().int().min(1).max(500).optional(),
  seedSalt: z.string().trim().min(1).max(64).default("demo-v1"),
  columns: z.array(ColumnSpecSchema).max(20).default([]),
  schemaMismatch: z.boolean().default(false),
  simulateFailure: z.boolean().default(false),
});

export type RunSeedGeneratorInput = z.input<typeof RunSeedGeneratorSchema>;
