import { z } from "zod";

export const F32_FEATURE_ID = "R36-F32";
export const F32_CONTRACT = "internal.core.v1";
export const F32_CLOUD_EVENT_TYPE =
  "com.atelier.r36.sandboxed_plugin_marketplace_hook_runtime.v1";

export const PluginCapabilitySchema = z.enum([
  "dom:read",
  "tokens:read",
  "hooks:before_build",
  "hooks:after_deploy",
  "net:none",
]);

export type PluginCapability = z.infer<typeof PluginCapabilitySchema>;

export const PluginStatusSchema = z.enum(["active", "paused", "archived"]);

export type PluginStatus = z.infer<typeof PluginStatusSchema>;

export const PluginInstallSchema = z.object({
  pluginSlug: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-z0-9][a-z0-9._-]*$/),
  version: z.string().min(1).max(64),
  capabilities: z.array(PluginCapabilitySchema).min(1),
  manifestSignatureHex: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/)
    .optional(),
  codeSource: z.string().min(1).max(65_536),
  maxExecMs: z.number().int().min(1).max(5_000).default(20),
});

export type PluginInstallInput = z.input<typeof PluginInstallSchema>;
export type PluginInstallParsed = z.infer<typeof PluginInstallSchema>;

export const PluginPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: PluginStatusSchema.optional(),
  capabilities: z.array(PluginCapabilitySchema).min(1).optional(),
});

export type PluginPatchInput = z.input<typeof PluginPatchSchema>;
export type PluginPatchParsed = z.infer<typeof PluginPatchSchema>;

export const ExecutePluginHookSchema = z.object({
  pluginId: z.string().min(1),
  hookName: z.string().min(1).max(128),
  requiredCapability: PluginCapabilitySchema,
  context: z.record(z.string(), z.unknown()).default({}),
});

export type ExecutePluginHookInput = z.input<typeof ExecutePluginHookSchema>;
export type ExecutePluginHookParsed = z.infer<typeof ExecutePluginHookSchema>;
