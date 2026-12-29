import { z } from "zod";

export const F37_FEATURE_ID = "R36-F37" as const;
export const F37_CONTRACT = "internal.core.v1" as const;
export const F37_CLOUD_EVENT_TYPE =
  "com.atelier.r36.cross_org_federated_sharing_data_marketplace.v1" as const;

export const FederationCapabilitySchema = z.enum([
  "dataset:read",
  "component:pull",
  "schema:sync",
  "telemetry:share",
]);
export type FederationCapability = z.infer<typeof FederationCapabilitySchema>;

export const FederationLinkStatusSchema = z.enum([
  "active",
  "paused",
  "revoked",
]);
export type FederationLinkStatus = z.infer<typeof FederationLinkStatusSchema>;

export const FederationLinkCreateSchema = z.object({
  peerOrgId: z.string().min(1),
  peerEndpoint: z.string().url(),
  sharedCapabilities: z.array(FederationCapabilitySchema).min(1),
  dataResidency: z.string().min(1).default("global"),
});
export type FederationLinkCreateInput = z.input<
  typeof FederationLinkCreateSchema
>;
export type FederationLinkCreate = z.infer<typeof FederationLinkCreateSchema>;

export const FederationLinkPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: FederationLinkStatusSchema.optional(),
});
export type FederationLinkPatchInput = z.input<
  typeof FederationLinkPatchSchema
>;
export type FederationLinkPatch = z.infer<typeof FederationLinkPatchSchema>;

export const NegotiateCapabilitySchema = z.object({
  linkId: z.string().min(1),
  requestedCapabilities: z.array(FederationCapabilitySchema),
  ttlSeconds: z.number().int().positive().default(3600),
});
export type NegotiateCapabilityInput = z.input<
  typeof NegotiateCapabilitySchema
>;
export type NegotiateCapability = z.infer<typeof NegotiateCapabilitySchema>;
