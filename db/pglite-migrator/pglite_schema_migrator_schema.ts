import { z } from "zod";

export const OrmDialectSchema = z.enum(["drizzle", "prisma"]);
export type OrmDialect = z.infer<typeof OrmDialectSchema>;

export const DesignerStatusSchema = z.enum(["active", "paused", "archived"]);
export type DesignerStatus = z.infer<typeof DesignerStatusSchema>;

export const CreateDesignerSchema = z.object({
  name: z.string().min(1).max(120),
  ormDialect: OrmDialectSchema.default("drizzle"),
  pgliteWasmVersion: z.string().min(1).max(40).default("0.2.15"),
  blockDestructiveDrops: z.boolean().default(true),
  autoPreMigrateDump: z.boolean().default(true),
});
export type CreateDesignerInput = z.input<typeof CreateDesignerSchema>;

export const UpdateDesignerSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  status: DesignerStatusSchema.optional(),
  blockDestructiveDrops: z.boolean().optional(),
  autoPreMigrateDump: z.boolean().optional(),
  expectedVersion: z.number().int().min(1),
});
export type UpdateDesignerInput = z.input<typeof UpdateDesignerSchema>;

export const PlanAndApplyMigrationSchema = z.object({
  designerId: z.string().min(1),
  migrationName: z.string().min(1).max(120),
  proposedSql: z.string().min(1).max(50000),
  currentSchemaSnapshot: z.string().default(""),
  dryRun: z.boolean().default(false),
});
export type PlanAndApplyMigrationInput = z.input<
  typeof PlanAndApplyMigrationSchema
>;

export interface DesignerPayload {
  name: string;
  ormDialect: OrmDialect;
  pgliteWasmVersion: string;
  blockDestructiveDrops: boolean;
  autoPreMigrateDump: boolean;
  status: DesignerStatus;
  lastMigrationName: string | null;
  lastBackupDumpSha256: string | null;
  appliedMigrationsCount: number;
  blockedMigrationsCount: number;
}
