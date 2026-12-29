import { z } from "zod";

export const PlaywrightGuardModeSchema = z.enum([
  "changed_route_smoke",
  "full_suite",
]);
export type PlaywrightGuardMode = z.infer<typeof PlaywrightGuardModeSchema>;

export const PlaywrightGuardStatusSchema = z.enum([
  "active",
  "paused",
  "archived",
]);
export type PlaywrightGuardStatus = z.infer<typeof PlaywrightGuardStatusSchema>;

export const ConsoleEventLevelSchema = z.enum([
  "log",
  "warn",
  "error",
  "pageerror",
]);
export type ConsoleEventLevel = z.infer<typeof ConsoleEventLevelSchema>;

export const ConsoleEventSchema = z.object({
  level: ConsoleEventLevelSchema,
  message: z.string().min(1),
});
export type ConsoleEvent = z.infer<typeof ConsoleEventSchema>;

export const NetworkResponseSchema = z.object({
  url: z.string().min(1),
  status: z.number().int().min(100).max(599),
});
export type NetworkResponse = z.infer<typeof NetworkResponseSchema>;

export const E2eScenarioSchema = z.object({
  route: z.string().min(1),
  actionLabel: z.string().min(1),
  clickSelector: z.string().min(1),
  consoleEvents: z.array(ConsoleEventSchema).default([]),
  networkResponses: z.array(NetworkResponseSchema).default([]),
});
export type E2eScenario = z.infer<typeof E2eScenarioSchema>;

export const CreatePlaywrightGuardSchema = z.object({
  name: z.string().min(1).max(120),
  defaultMode: PlaywrightGuardModeSchema.default("changed_route_smoke"),
  isolatedTestDbUrl: z
    .string()
    .min(1)
    .default("sqlite://:memory:?isolated=true"),
  failOnConsoleError: z.boolean().default(true),
  failOnNetwork5xx: z.boolean().default(true),
  timeoutMs: z.number().int().min(1000).max(120000).default(15000),
});
export type CreatePlaywrightGuardInput = z.infer<
  typeof CreatePlaywrightGuardSchema
>;

export const UpdatePlaywrightGuardSchema = z.object({
  expectedVersion: z.number().int().min(1),
  name: z.string().min(1).max(120).optional(),
  defaultMode: PlaywrightGuardModeSchema.optional(),
  isolatedTestDbUrl: z.string().min(1).optional(),
  failOnConsoleError: z.boolean().optional(),
  failOnNetwork5xx: z.boolean().optional(),
  timeoutMs: z.number().int().min(1000).max(120000).optional(),
  status: PlaywrightGuardStatusSchema.optional(),
});
export type UpdatePlaywrightGuardInput = z.infer<
  typeof UpdatePlaywrightGuardSchema
>;

export const ExecuteE2eGuardSchema = z.object({
  mode: PlaywrightGuardModeSchema.optional(),
  changedRoutes: z.array(z.string().min(1)).default([]),
  scenarios: z.array(E2eScenarioSchema).min(1),
});
export type ExecuteE2eGuardInput = z.infer<typeof ExecuteE2eGuardSchema>;

export interface PlaywrightGuardPayload {
  name: string;
  defaultMode: PlaywrightGuardMode;
  isolatedTestDbUrl: string;
  failOnConsoleError: boolean;
  failOnNetwork5xx: boolean;
  timeoutMs: number;
}

export interface PlaywrightGuardFixHint {
  kind: "console_error" | "pageerror" | "network_5xx";
  route: string;
  actionLabel: string;
  detail: string;
  suggestion: string;
}

export interface PlaywrightGuardExecutionSummary {
  runId: string;
  guardId: string;
  tenantId: string;
  mode: PlaywrightGuardMode;
  routesTested: number;
  executedRoutes: string[];
  consoleErrorsCaught: number;
  network5xxCaught: number;
  passed: boolean;
  latencyMs: number;
  runSha256: string;
  fixHints: PlaywrightGuardFixHint[];
  createdAtMs: number;
}
