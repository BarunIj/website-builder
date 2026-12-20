import { z } from "zod";

export const CreateDebuggerSchema = z.object({
  name: z.string().min(1).max(120),
  runtimeTarget: z
    .enum(["nitro", "hono", "edge-worker", "node-http"])
    .default("hono"),
  ringBufferSize: z.number().int().min(10).max(10_000).default(500),
  inspectSloMs: z.number().int().min(1).max(1_000).default(50),
  enableR38Autofix: z.boolean().default(true),
  enableR07TelemetryHook: z.boolean().default(true),
});

export type CreateDebuggerInput = z.input<typeof CreateDebuggerSchema>;

export const UpdateDebuggerSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  status: z.enum(["active", "paused", "archived"]).optional(),
  ringBufferSize: z.number().int().min(10).max(10_000).optional(),
  enableR38Autofix: z.boolean().optional(),
  expectedVersion: z.number().int().min(1),
});

export type UpdateDebuggerInput = z.input<typeof UpdateDebuggerSchema>;

export const IngestTraceSchema = z.object({
  debuggerId: z.string().min(1),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "WEBHOOK"]),
  routePath: z.string().min(1).max(260),
  statusCode: z.number().int().min(100).max(599),
  headers: z.record(z.string(), z.string()).default({}),
  payloadText: z.string().max(50_000).default(""),
  errorMessage: z.string().max(2_000).optional(),
});

export type IngestTraceInput = z.input<typeof IngestTraceSchema>;

export interface DebuggerPayload {
  name: string;
  runtimeTarget: "nitro" | "hono" | "edge-worker" | "node-http";
  ringBufferSize: number;
  inspectSloMs: number;
  enableR38Autofix: boolean;
  enableR07TelemetryHook: boolean;
}
