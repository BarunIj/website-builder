import { z } from "zod";

export const ReusableRegistryAbiVersionSchema = z.enum(["v1", "v2"]);
export type ReusableRegistryAbiVersion = z.infer<
  typeof ReusableRegistryAbiVersionSchema
>;

export const ReusableRegistryCapabilitySchema = z.enum([
  "dom-read",
  "design-tokens",
  "state-sync",
  "storage-scoped",
]);
export type ReusableRegistryCapability = z.infer<
  typeof ReusableRegistryCapabilitySchema
>;

export const ReusableRegistryStatusSchema = z.enum([
  "published",
  "deprecated",
  "quarantined",
  "degraded_fallback",
]);
export type ReusableRegistryStatus = z.infer<
  typeof ReusableRegistryStatusSchema
>;

export const ReusableRegistryCreateSchema = z.object({
  packageName: z.string().regex(/^@[a-z0-9-]+\/[a-z0-9-]+$/),
  semver: z.string().regex(/^\d+\.\d+\.\d+$/),
  abiVersion: ReusableRegistryAbiVersionSchema.default("v1"),
  capabilities: z.array(ReusableRegistryCapabilitySchema).min(1).max(8),
  cpuQuotaMs: z.number().int().min(5).max(5000).default(250),
  memoryQuotaMb: z.number().int().min(8).max(512).default(64),
  bundleSource: z.string().min(1).max(64_000),
  simulateDegraded: z.boolean().optional(),
});

export type ReusableRegistryCreateInput = z.infer<
  typeof ReusableRegistryCreateSchema
>;

export const ReusableRegistryPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: ReusableRegistryStatusSchema.optional(),
  cpuQuotaMs: z.number().int().min(5).max(5000).optional(),
  memoryQuotaMb: z.number().int().min(8).max(512).optional(),
});

export type ReusableRegistryPatchInput = z.infer<
  typeof ReusableRegistryPatchSchema
>;

export const ReusableRegistryExecuteSchema = z.object({
  props: z.record(z.string(), z.unknown()).optional(),
  targetAbi: ReusableRegistryAbiVersionSchema.optional(),
});

export type ReusableRegistryExecuteInput = z.infer<
  typeof ReusableRegistryExecuteSchema
>;

export interface AbiV1ComponentNode {
  tag: string;
  attrs: Record<string, unknown>;
  children: unknown[];
}

export interface AbiV2ComponentNode {
  nodeType: string;
  properties: Record<string, unknown>;
  slots: unknown[];
  abi: "v2";
}

export const AbiV1ComponentNodeSchema = z.object({
  tag: z.string().min(1),
  attrs: z.record(z.string(), z.unknown()),
  children: z.array(z.unknown()),
});

export const AbiV2ComponentNodeSchema = z.object({
  nodeType: z.string().min(1),
  properties: z.record(z.string(), z.unknown()),
  slots: z.array(z.unknown()),
  abi: z.literal("v2"),
});

export interface AbiLensTranslationResult<
  T extends AbiV1ComponentNode | AbiV2ComponentNode =
    | AbiV1ComponentNode
    | AbiV2ComponentNode,
> {
  sourceAbi: ReusableRegistryAbiVersion;
  targetAbi: ReusableRegistryAbiVersion;
  translated: T;
  sourceDigest: string;
  translatedDigest: string;
  roundtripDigest: string;
  roundtripVerified: boolean;
}

export type IsolateLifecycleHook = "onInit" | "onRender" | "onDispose";

export interface IsolateExecutionResult {
  coldStartMs: number;
  executionMs: number;
  lifecycleTrace: IsolateLifecycleHook[];
  output: unknown;
  crashed: boolean;
  crashReason?: string;
  abiVersion: ReusableRegistryAbiVersion;
  translatedOutput?: AbiV1ComponentNode | AbiV2ComponentNode;
  abiTranslation?: AbiLensTranslationResult<
    AbiV1ComponentNode | AbiV2ComponentNode
  >;
}

export interface ReusableRegistryManifestPayload {
  packageName: string;
  semver: string;
  abiVersion: ReusableRegistryAbiVersion;
  capabilities: ReusableRegistryCapability[];
  cpuQuotaMs: number;
  memoryQuotaMb: number;
  bundleSource?: string;
  bundleByteLength: number;
  bundleIntegrityDigest: string;
  abiLensChecksum: string;
  manifestChecksum: string;
  sandboxValidated: boolean;
  degradedFallback: boolean;
  fallbackPolicy?: string;
  fallbackReason?: string;
}
