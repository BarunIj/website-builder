import { z } from "zod";

export const F18_FEATURE_ID = "R36-F18" as const;
export const F18_OWNER_ID = "OWN-19" as const;
export const F18_CLOUD_EVENT_TYPE =
  "com.atelier.r36.r08_zero_knowledge_e2ee_sensitive_vault_mode.v1" as const;

export const E2eeVaultCreateSchema = z.object({
  vaultKeyId: z.string().min(2).max(128),
  plaintextSecret: z.string().min(1).max(32768),
  clientPassphrase: z.string().min(8).max(256),
  allowedSubjects: z
    .array(z.string().min(2))
    .min(1)
    .max(64)
    .default(["actor:owner"]),
  keyVersion: z.number().int().min(1).default(1),
  simulateDegraded: z.boolean().optional(),
});

export const E2eeVaultUnsealSchema = z.object({
  envelopeId: z.string().min(4),
  clientPassphrase: z.string().min(8).max(256),
  subject: z.string().min(2),
});

export const E2eeVaultPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  allowedSubjects: z.array(z.string().min(2)).min(1).max(64).optional(),
  status: z
    .enum(["sealed", "rotated", "revoked", "degraded_fallback"])
    .optional(),
});

export type E2eeVaultCreateInput = z.infer<typeof E2eeVaultCreateSchema>;
export type E2eeVaultUnsealInput = z.infer<typeof E2eeVaultUnsealSchema>;
export type E2eeVaultPatchInput = z.infer<typeof E2eeVaultPatchSchema>;
