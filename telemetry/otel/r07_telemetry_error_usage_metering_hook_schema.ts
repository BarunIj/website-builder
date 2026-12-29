import { z } from "zod";

export const OtelSpanSchema = z
  .object({
    traceId: z.string().min(8).max(64),
    spanId: z.string().min(4).max(32),
    operation: z.string().min(1).max(160),
    statusCode: z.number().int().min(100).max(599),
    latencyMs: z.number().nonnegative().max(1e9),
    costUsd: z.number().nonnegative().max(1e9).default(0),
    error: z.boolean().default(false),
    attributes: z
      .record(
        z.string().max(80),
        z.union([z.string().max(256), z.boolean(), z.number()]),
      )
      .refine((v) => Object.keys(v).length <= 32)
      .optional(),
  })
  .strict();

export type OtelSpanInput = z.infer<typeof OtelSpanSchema>;

export const OtelTelemetryCreateSchema = z.object({
  serviceName: z.string().min(1).max(120),
  windowLabel: z.string().min(1).max(80).default("5m"),
  sloTargetAvailability: z.number().min(0.5).max(1).default(0.999),
  p95ThresholdMs: z.number().positive().max(1e9).default(250),
  costAnomalyThresholdUsd: z.number().nonnegative().max(1e9).default(0.25),
  headSampleRate: z.number().min(0).max(1).default(0.1),
  spans: z.array(OtelSpanSchema).min(1).max(2000),
  simulateDegraded: z.boolean().optional(),
});

export type OtelTelemetryCreateInput = z.infer<
  typeof OtelTelemetryCreateSchema
>;

export const OtelTelemetryPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["healthy", "slo_breach", "degraded_fallback"]).optional(),
  sloTargetAvailability: z.number().min(0.5).max(1).optional(),
});

export type OtelTelemetryPatchInput = z.infer<typeof OtelTelemetryPatchSchema>;

export const OtelSampleCheckSchema = z.object({
  p95ThresholdMs: z.number().positive().max(1e9).default(250),
  costAnomalyThresholdUsd: z.number().nonnegative().max(1e9).default(0.25),
  headSampleRate: z.number().min(0).max(1).default(0.1),
  spans: z.array(OtelSpanSchema).min(1).max(2000),
});

export type OtelSampleCheckInput = z.infer<typeof OtelSampleCheckSchema>;
