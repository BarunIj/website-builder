import { z } from "zod";

export const PropFieldTypeSchema = z.enum([
  "string",
  "number",
  "boolean",
  "enum",
  "slot",
]);

export const PropFieldSchema = z.object({
  name: z.string().min(1).max(80),
  type: PropFieldTypeSchema,
  required: z.boolean().default(false),
  defaultValue: z.string().optional(),
});

export const BridgeStatusSchema = z.enum(["active", "paused", "archived"]);

export const SyncDirectionSchema = z.enum(["export_to_r05", "import_from_r05"]);

export const CreateBridgeSchema = z.object({
  name: z.string().min(1).max(120),
  cssLayerName: z.string().min(1).max(80).default("wb-island"),
  enforceScopedCssLayer: z.boolean().default(true),
});

export const UpdateBridgeSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  status: BridgeStatusSchema.optional(),
  cssLayerName: z.string().min(1).max(80).optional(),
  enforceScopedCssLayer: z.boolean().optional(),
  expectedVersion: z.number().int().min(1),
});

export const SyncIslandSchema = z.object({
  bridgeId: z.string().min(1),
  componentName: z.string().min(1).max(80),
  direction: SyncDirectionSchema,
  sourceProps: z.array(PropFieldSchema).min(1),
  targetProps: z.array(PropFieldSchema).optional(),
  rawCss: z.string().default(""),
});

export type PropFieldType = z.infer<typeof PropFieldTypeSchema>;
export type PropField = z.infer<typeof PropFieldSchema>;
export type BridgeStatus = z.infer<typeof BridgeStatusSchema>;
export type SyncDirection = z.infer<typeof SyncDirectionSchema>;
export type CreateBridgeInput = z.input<typeof CreateBridgeSchema>;
export type UpdateBridgeInput = z.input<typeof UpdateBridgeSchema>;
export type SyncIslandInput = z.input<typeof SyncIslandSchema>;

export interface BridgePayload {
  name: string;
  cssLayerName: string;
  enforceScopedCssLayer: boolean;
}
