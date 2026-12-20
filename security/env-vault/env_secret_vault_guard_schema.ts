import { z } from "zod";

export const DEFAULT_REQUIRED_ENV_KEYS = [
  "DATABASE_URL",
  "SESSION_SECRET",
] as const;

export const KeychainBackendSchema = z.enum([
  "os-keychain",
  "encrypted-sqlite",
]);
export type KeychainBackend = z.infer<typeof KeychainBackendSchema>;

export const VaultStatusSchema = z.enum(["active", "paused", "archived"]);
export type VaultStatus = z.infer<typeof VaultStatusSchema>;

export const CreateVaultSchema = z.object({
  name: z.string().min(1).max(120),
  keychainBackend: KeychainBackendSchema.default("os-keychain"),
  blockOnLeakedSecrets: z.boolean().default(true),
  requiredEnvKeys: z
    .array(z.string().min(1).max(120))
    .default([...DEFAULT_REQUIRED_ENV_KEYS]),
});

export const UpdateVaultSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  status: VaultStatusSchema.optional(),
  blockOnLeakedSecrets: z.boolean().optional(),
  requiredEnvKeys: z.array(z.string().min(1).max(120)).optional(),
  expectedVersion: z.number().int().min(1),
});

export const ScanFileSchema = z.object({
  path: z.string().min(1).max(512),
  content: z.string(),
});

export const ScanBundleSchema = z.object({
  vaultId: z.string().min(1),
  files: z.array(ScanFileSchema).min(1),
  envVars: z.record(z.string(), z.string()).default({}),
});

export const EncryptSecretSchema = z.object({
  vaultId: z.string().min(1),
  keyName: z.string().min(1).max(120),
  plaintextValue: z.string().min(1).max(4096),
});

export type CreateVaultInput = z.input<typeof CreateVaultSchema>;
export type CreateVaultParsed = z.output<typeof CreateVaultSchema>;
export type UpdateVaultInput = z.input<typeof UpdateVaultSchema>;
export type ScanBundleInput = z.input<typeof ScanBundleSchema>;
export type EncryptSecretInput = z.input<typeof EncryptSecretSchema>;

export interface VaultPayload {
  name: string;
  keychainBackend: KeychainBackend;
  blockOnLeakedSecrets: boolean;
  requiredEnvKeys: string[];
}
