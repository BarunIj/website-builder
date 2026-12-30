import { z } from "zod";

export const DagTaskSchema = z
  .object({
    id: z.string().min(1).max(128),
    dependsOn: z.array(z.string().min(1).max(128)).default([]),
    targetPath: z.string().min(1).max(256),
    source: z.string().min(1).max(65536).optional(),
  })
  .strict();

export const LocalFirstCodegenCreateSchema = z.object({
  appName: z.string().min(1).max(128),
  prompt: z.string().min(1).max(16_000),
  framework: z
    .enum(["react-vite", "nextjs", "astro", "sveltekit"])
    .default("react-vite"),
  designTokensVersion: z.string().default("dtcg.v1"),
  tasks: z.array(DagTaskSchema).min(1).max(64),
  simulateDegraded: z.boolean().optional(),
});

export type LocalFirstCodegenCreateInput = z.infer<
  typeof LocalFirstCodegenCreateSchema
>;

export const LocalFirstCodegenPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["compiled", "checkpointed", "degraded_fallback"]).optional(),
  prompt: z.string().min(1).max(16_000).optional(),
  tasks: z.array(DagTaskSchema).min(1).max(64).optional(),
});

export type LocalFirstCodegenPatchInput = z.infer<
  typeof LocalFirstCodegenPatchSchema
>;
