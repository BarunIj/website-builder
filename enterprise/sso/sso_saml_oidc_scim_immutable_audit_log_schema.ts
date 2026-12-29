import { z } from "zod";

export const FEATURE_ID = "R36-F27" as const;
export const CONTRACT_ID = "OWN-19" as const;
export const GRPC_CONTRACT = "contracts.auth.rebac.grpc.v1" as const;
export const CLOUD_EVENT_TYPE =
  "com.atelier.r36.sso_saml_oidc_scim_immutable_audit_log.v1" as const;

export const SsoProviderTypeSchema = z.enum(["saml", "oidc"]);
export type SsoProviderType = z.infer<typeof SsoProviderTypeSchema>;

export const RebacRoleSchema = z.enum(["viewer", "editor", "admin", "owner"]);
export type RebacRole = z.infer<typeof RebacRoleSchema>;

export const ScimOperationSchema = z.enum([
  "user.provision",
  "user.deprovision",
  "group.sync",
]);
export type ScimOperation = z.infer<typeof ScimOperationSchema>;

export const SsoProviderCreateSchema = z.object({
  providerType: SsoProviderTypeSchema,
  issuerUrl: z.string().url(),
  audience: z.string().min(1),
  scimEnabled: z.boolean().default(true),
  groupRoleMap: z.record(z.string(), RebacRoleSchema),
  enforceJitProvisioning: z.boolean().default(true),
});
export type SsoProviderCreateInput = z.input<typeof SsoProviderCreateSchema>;
export type SsoProviderCreate = z.infer<typeof SsoProviderCreateSchema>;

export const SsoProviderPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.string().min(1).optional(),
  scimEnabled: z.boolean().optional(),
  groupRoleMap: z.record(z.string(), RebacRoleSchema).optional(),
});
export type SsoProviderPatchInput = z.input<typeof SsoProviderPatchSchema>;
export type SsoProviderPatch = z.infer<typeof SsoProviderPatchSchema>;

export const ScimSyncEventSchema = z.object({
  operation: ScimOperationSchema,
  externalUserId: z.string().min(1),
  email: z.string().email(),
  groups: z.array(z.string().min(1)),
  active: z.boolean().default(true),
});
export type ScimSyncEventInput = z.input<typeof ScimSyncEventSchema>;
export type ScimSyncEvent = z.infer<typeof ScimSyncEventSchema>;

export const VerifySsoAssertionSchema = z.object({
  assertionPayload: z.string().min(1),
  signatureHex: z.string().min(1),
});
export type VerifySsoAssertionInput = z.infer<typeof VerifySsoAssertionSchema>;
