import { z } from "zod";

export const F31_FEATURE_ID = "R36-F31";
export const F31_CONTRACT = "internal.core.v1";
export const F31_CLOUD_EVENT_TYPE =
  "com.atelier.r36.air_gapped_sovereign_docker_helm_bundle.v1";

export const SovereignBundleCreateSchema = z.object({
  releaseName: z
    .string()
    .min(2)
    .max(63)
    .regex(/^[a-z0-9-]+$/),
  chartVersion: z
    .string()
    .regex(/^\d+\.\d+\.\d+(-[a-z0-9.-]+)?$/)
    .default("1.0.0"),
  registryMirror: z
    .string()
    .min(3)
    .max(255)
    .default("registry.internal.local:5000"),
  airGapped: z.boolean().default(true),
  replicas: z.number().int().min(1).max(20).default(2),
  images: z
    .array(
      z.object({
        name: z.string().min(1).max(128),
        tag: z.string().min(1).max(64),
        digestSha256: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      }),
    )
    .min(1),
  enableTlsSecretRef: z.boolean().default(true),
});

export const SovereignBundlePatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["active", "paused", "archived", "deployed"]).optional(),
  replicas: z.number().int().min(1).max(20).optional(),
  chartVersion: z
    .string()
    .regex(/^\d+\.\d+\.\d+(-[a-z0-9.-]+)?$/)
    .optional(),
});

export const ReconcileBundleSchema = z.object({
  bundleId: z.string().min(1),
  targetNamespace: z
    .string()
    .min(1)
    .max(63)
    .regex(/^[a-z0-9-]+$/)
    .default("atelier-sovereign"),
  observedColdBootMs: z.number().int().min(0).max(300_000).optional(),
});

export type SovereignBundleCreateInput = z.infer<
  typeof SovereignBundleCreateSchema
>;
export type SovereignBundlePatchInput = z.infer<
  typeof SovereignBundlePatchSchema
>;
export type ReconcileBundleInput = z.infer<typeof ReconcileBundleSchema>;
