import { z } from "zod";

export const RebacRelationSchema = z.enum([
  "owner",
  "editor",
  "viewer",
  "billing_admin",
  "member",
  "parent",
]);

export const RebacObjectTypeSchema = z.enum([
  "workspace",
  "project",
  "deployment",
  "secret_vault",
  "group",
]);

export const RebacStatusSchema = z.enum([
  "allowed",
  "denied",
  "degraded_fallback",
]);

export const RebacTupleSchema = z.object({
  subject: z.string().min(3).max(256),
  relation: RebacRelationSchema,
  objectType: RebacObjectTypeSchema,
  objectId: z.string().min(1).max(128),
  objectTenantId: z.string().min(1).max(128),
});

export const R22RebacCreateSchema = z.object({
  checkSubject: z.string().min(3).max(256),
  checkRelation: RebacRelationSchema,
  checkObjectType: RebacObjectTypeSchema,
  checkObjectId: z.string().min(1).max(128),
  tuples: z.array(RebacTupleSchema).min(1).max(100),
  simulateDegraded: z.boolean().optional(),
});

export const R22RebacPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: RebacStatusSchema.optional(),
  tuples: z.array(RebacTupleSchema).min(1).max(100).optional(),
});

export const R22RebacLookupResourcesSchema = z.object({
  tenantId: z.string().min(1).max(128),
  subject: z.string().min(3).max(256),
  relation: RebacRelationSchema,
  objectType: RebacObjectTypeSchema,
});

export type RebacRelation = z.infer<typeof RebacRelationSchema>;
export type RebacObjectType = z.infer<typeof RebacObjectTypeSchema>;
export type RebacStatus = z.infer<typeof RebacStatusSchema>;
export type RebacTuple = z.infer<typeof RebacTupleSchema>;
export type R22RebacCreateInput = z.infer<typeof R22RebacCreateSchema>;
export type R22RebacPatchInput = z.infer<typeof R22RebacPatchSchema>;
export type R22RebacLookupResourcesInput = z.infer<
  typeof R22RebacLookupResourcesSchema
>;
