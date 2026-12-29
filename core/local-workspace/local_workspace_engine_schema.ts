import { z } from "zod";

export const F41_FEATURE_ID = "R36-F41";
export const F41_ROUTE =
  "/api/v2/website_builder/local-first-zero-token-tax-workspace-engine";
export const F41_ALIAS = "/f41-local-workspace-engine";
export const F41_BOOT_SLA_MS = 200;

export const PermissionScopeSchema = z.enum(["read", "read-write", "admin"]);
export type PermissionScope = z.infer<typeof PermissionScopeSchema>;

export const WorkspaceProviderSchema = z.enum([
  "local-ollama",
  "byok-openai",
  "byok-anthropic",
  "byok-gemini",
  "none",
]);
export type WorkspaceProvider = z.infer<typeof WorkspaceProviderSchema>;

export const LocalWorkspaceCreateSchema = z.object({
  name: z.string().min(1).max(120),
  rootPath: z
    .string()
    .min(1)
    .max(512)
    .refine(
      (p) => !p.includes(".."),
      "rootPath must not contain path traversal segments",
    ),
  provider: WorkspaceProviderSchema.default("local-ollama"),
  zeroEgressEnforced: z.boolean().default(true),
  grantedScopes: z.array(PermissionScopeSchema).min(1).default(["read-write"]),
});
export type LocalWorkspaceCreateInput = z.infer<
  typeof LocalWorkspaceCreateSchema
>;

export const LocalWorkspacePatchSchema = z.object({
  expectedVersion: z.number().int().positive(),
  name: z.string().min(1).max(120).optional(),
  provider: WorkspaceProviderSchema.optional(),
  zeroEgressEnforced: z.boolean().optional(),
  grantedScopes: z.array(PermissionScopeSchema).min(1).optional(),
  status: z.enum(["active", "paused", "archived"]).optional(),
});
export type LocalWorkspacePatchInput = z.infer<
  typeof LocalWorkspacePatchSchema
>;

export const IndexEntrySchema = z.object({
  workspaceId: z.string().min(1),
  relativePath: z
    .string()
    .min(1)
    .max(512)
    .refine(
      (p) => !p.startsWith("/") && !p.includes(".."),
      "relativePath must be relative and must not contain traversal segments",
    ),
  content: z.string().max(1_000_000),
  permissionScope: PermissionScopeSchema.default("read-write"),
});
export type IndexEntryInput = z.infer<typeof IndexEntrySchema>;
