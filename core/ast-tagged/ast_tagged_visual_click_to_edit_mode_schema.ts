import { z } from "zod";

export const AstClickToEditStatusSchema = z.enum([
  "synced",
  "compacted",
  "degraded_fallback",
]);

export type AstClickToEditStatus = z.infer<typeof AstClickToEditStatusSchema>;

export const AstClickToEditOperationSchema = z.object({
  prop: z.string().min(1),
  previousValue: z.string().optional(),
  nextValue: z.string(),
});

export type AstClickToEditOperation = z.infer<
  typeof AstClickToEditOperationSchema
>;

export const AstClickToEditCreateSchema = z.object({
  filePath: z.string().min(1).max(512),
  astNodeId: z.string().regex(/^dyad:[a-zA-Z0-9._:-]+$/),
  lamportClock: z.number().int().min(1),
  vectorClock: z.record(z.string(), z.number().int().min(0)).default({}),
  operations: z.array(AstClickToEditOperationSchema).min(1).max(100),
  simulateDegraded: z.boolean().optional(),
});

export type AstClickToEditCreateInput = z.infer<
  typeof AstClickToEditCreateSchema
>;

export const AstClickToEditPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: AstClickToEditStatusSchema.optional(),
  lamportClock: z.number().int().min(1).optional(),
  operations: z.array(AstClickToEditOperationSchema).min(1).max(100).optional(),
});

export type AstClickToEditPatchInput = z.infer<
  typeof AstClickToEditPatchSchema
>;

export interface AstClickToEditStoredPayload {
  document?: import("./source_adapter").Revision;
  filePath: string;
  astNodeId: string;
  lamportClock: number;
  vectorClock: Record<string, number>;
  operations: AstClickToEditOperation[];
  compactedProps: Record<string, string>;
  snapshotDigest: string;
  compactedCount: number;
  reconciledAt: number;
  fallbackReason?: string;
}
