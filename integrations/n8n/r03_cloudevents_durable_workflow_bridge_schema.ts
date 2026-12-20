import { z } from "zod";

export const R36_F13_FEATURE_ID = "R36-F13" as const;
export const R36_F13_OWNER = "OWN-05" as const;
export const R36_F13_CONTRACT_ID = "contracts.workflow.cloudevents.v1" as const;
export const R36_F13_CLOUDEVENT_TYPE =
  "com.atelier.r36.r03_cloudevents_durable_workflow_bridge.v1" as const;
export const R36_F13_CLOUDEVENT_SOURCE =
  "urn:atelier:r36:r03-cloudevents-durable-workflow-bridge" as const;

export const WorkflowBridgeStatusSchema = z.enum([
  "queued",
  "delivered",
  "dead_letter",
  "degraded_fallback",
]);

export type WorkflowBridgeStatus = z.infer<typeof WorkflowBridgeStatusSchema>;

export const WorkflowBridgeCreateSchema = z.object({
  workflowId: z.string().min(1).max(200),
  targetUrl: z.string().url(),
  eventType: z.string().min(3).max(200),
  subject: z.string().min(1).max(500).optional(),
  data: z.record(z.string(), z.unknown()),
  maxRetries: z.number().int().min(1).max(10).default(3),
  simulateDegraded: z.boolean().optional(),
});

export type WorkflowBridgeCreateInput = z.infer<
  typeof WorkflowBridgeCreateSchema
>;

export const WorkflowBridgePatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: WorkflowBridgeStatusSchema.optional(),
  targetUrl: z.string().url().optional(),
});

export type WorkflowBridgePatchInput = z.infer<
  typeof WorkflowBridgePatchSchema
>;

export const PollOutboxInputSchema = z.object({
  limit: z.number().int().min(1).max(100).optional(),
  nowMs: z.number().int().optional(),
  failTargetUrls: z.array(z.string().min(1)).optional(),
});

export type PollOutboxInput = z.infer<typeof PollOutboxInputSchema>;
