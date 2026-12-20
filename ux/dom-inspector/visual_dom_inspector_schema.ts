import { z } from "zod";

export const InspectorStatusSchema = z.enum(["active", "paused", "archived"]);
export type InspectorStatus = z.infer<typeof InspectorStatusSchema>;

export const CreateInspectorSchema = z.object({
  name: z.string().trim().min(1).max(120),
  designSystemPrefix: z.string().trim().min(1).max(32).default("tw"),
  directLocalAstWrite: z.boolean().default(true),
});
export type CreateInspectorInput = z.infer<typeof CreateInspectorSchema>;

export const UpdateInspectorSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  status: InspectorStatusSchema.optional(),
  directLocalAstWrite: z.boolean().optional(),
  expectedVersion: z.number().int().min(1),
});
export type UpdateInspectorInput = z.infer<typeof UpdateInspectorSchema>;

export const ApplyStyleOverrideSchema = z.object({
  inspectorId: z.string().trim().min(1).max(128),
  filePath: z.string().trim().min(1).max(260),
  elementSelector: z.string().trim().min(1).max(160),
  sourceJsx: z.string().min(1).max(50000),
  classOverrides: z.array(z.string().trim().min(1).max(120)).min(1),
});
export type ApplyStyleOverrideInput = z.infer<typeof ApplyStyleOverrideSchema>;

export interface InspectorPayload {
  name: string;
  designSystemPrefix: string;
  directLocalAstWrite: boolean;
}
