import { z } from "zod";

export const FEATURE_ID_F69 = "R36-F69" as const;

export const DEFAULT_EDGE_TARGET_CNAME = "edge.builder-cdn.internal";
export const DEFAULT_CACHE_CONTROL_HEADER =
  "public, max-age=300, s-maxage=86400, stale-while-revalidate=604800";

/**
 * Valid RFC-1035 / RFC-1123 DNS hostname regex.
 * Rejects protocols (http://, https://), slashes, ports, wildcards, underscores, and whitespace.
 */
export const DNS_HOSTNAME_REGEX =
  /^(?=.{1,253}$)(?!-)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export const HostnameSchema = z
  .string()
  .trim()
  .min(4, "Hostname is too short.")
  .max(253, "Hostname exceeds 253 characters.")
  .regex(
    DNS_HOSTNAME_REGEX,
    "Invalid DNS hostname. Provide a bare domain without protocol, path, or slashes.",
  )
  .transform((value) => value.toLowerCase());

export const CustomDomainStatusSchema = z.enum([
  "pending_dns",
  "verified",
  "ssl_active",
  "error",
  "deleted",
]);
export type CustomDomainStatus = z.infer<typeof CustomDomainStatusSchema>;

export const DnsRegistrarSchema = z.enum([
  "cloudflare",
  "godaddy",
  "namecheap",
  "route53",
  "google_domains",
  "generic",
]);
export type DnsRegistrar = z.infer<typeof DnsRegistrarSchema>;

export const DnsRecordTypeSchema = z.enum(["CNAME", "TXT"]);
export type DnsRecordType = z.infer<typeof DnsRecordTypeSchema>;

export const DnsVerificationRecordSchema = z.object({
  type: DnsRecordTypeSchema,
  host: z.string().min(1),
  value: z.string().min(1),
  ttlSeconds: z.number().int().min(60).max(86_400),
  purpose: z.string().min(1),
});
export type DnsVerificationRecord = z.infer<typeof DnsVerificationRecordSchema>;

export const EdgeCacheHeadersSchema = z.object({
  cacheControl: z.string().min(1),
  cdnCacheControl: z.string().min(1),
  strictTransportSecurity: z.string().min(1),
  xContentTypeOptions: z.literal("nosniff"),
  xEdgeCacheWiring: z.literal("enabled"),
});
export type EdgeCacheHeaders = z.infer<typeof EdgeCacheHeadersSchema>;

export const CreateCustomDomainSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(120),
  hostname: HostnameSchema,
  targetCname: HostnameSchema.optional().default(DEFAULT_EDGE_TARGET_CNAME),
  registrar: DnsRegistrarSchema.optional().default("generic"),
  edgeCacheEnabled: z.boolean().optional().default(true),
  cacheControlHeader: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .optional()
    .default(DEFAULT_CACHE_CONTROL_HEADER),
});
export type CreateCustomDomainInput = z.infer<typeof CreateCustomDomainSchema>;

export const UpdateCustomDomainSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().trim().min(1).max(120).optional(),
  targetCname: HostnameSchema.optional(),
  registrar: DnsRegistrarSchema.optional(),
  edgeCacheEnabled: z.boolean().optional(),
  cacheControlHeader: z.string().trim().min(1).max(256).optional(),
  status: CustomDomainStatusSchema.exclude(["deleted"]).optional(),
});
export type UpdateCustomDomainInput = z.infer<typeof UpdateCustomDomainSchema>;

export const VerifyCustomDomainSchema = z.object({
  dnsRecordPresent: z.boolean(),
  registrar: DnsRegistrarSchema.optional(),
  edgeCacheEnabled: z.boolean().optional(),
  cacheControlHeader: z.string().trim().min(1).max(256).optional(),
  simulatedError: z.boolean().optional().default(false),
});
export type VerifyCustomDomainInput = z.infer<typeof VerifyCustomDomainSchema>;

export interface CustomDomainPayload {
  name: string;
  hostname: string;
  targetCname: string;
  registrar: DnsRegistrar;
  verificationToken: string;
  dnsRecords: DnsVerificationRecord[];
  dnsVerified: boolean;
  tlsVersion: "TLSv1.3" | "TLS_PENDING";
  autoTlsEnabled: true;
  edgeCacheEnabled: boolean;
  edgeCacheHeaders: EdgeCacheHeaders;
  guidedSteps: string[];
  lastVerifySha256: string | null;
  lastVerifiedAt: number | null;
}
