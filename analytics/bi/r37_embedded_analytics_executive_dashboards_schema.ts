import { z } from "zod";

export const FEATURE_ID = "R36-F23";
export const CONTRACT_ID = "OWN-15";
export const CONTRACT_VERSION = "contracts.bi.embed.jwt.v1";
export const CLOUD_EVENT_TYPE =
  "com.atelier.r36.r37_embedded_analytics_executive_dashboards.v1";

export const ReportWidgetSchema = z.object({
  id: z.string().min(1),
  metric: z.string().min(1),
  aggregation: z.string().min(1),
});

export const ReportScheduleCreateSchema = z.object({
  dashboardId: z.string().min(1),
  title: z.string().min(1),
  cronExpression: z.string().min(1),
  timezone: z.string().min(1).default("UTC"),
  rlsFilters: z.record(z.string(), z.unknown()).default({}),
  widgets: z.array(ReportWidgetSchema).min(1),
  ttlSeconds: z.number().int().min(60).max(3600).default(600),
});

export const ReportSchedulePatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.string().min(1).optional(),
  cronExpression: z.string().min(1).optional(),
  rlsFilters: z.record(z.string(), z.unknown()).optional(),
});

export const MintEmbedJwtSchema = z.object({
  dashboardId: z.string().min(1),
  subject: z.string().min(1),
  rlsFilters: z.record(z.string(), z.unknown()).optional(),
  ttlSeconds: z.number().int().min(60).max(3600).default(600),
});

export const VerifyEmbedJwtSchema = z.object({
  token: z.string().min(1),
});

export type ReportWidget = z.infer<typeof ReportWidgetSchema>;
export type ReportScheduleCreateInput = z.input<
  typeof ReportScheduleCreateSchema
>;
export type ReportScheduleCreateParsed = z.infer<
  typeof ReportScheduleCreateSchema
>;
export type ReportSchedulePatchInput = z.infer<
  typeof ReportSchedulePatchSchema
>;
export type MintEmbedJwtInput = z.input<typeof MintEmbedJwtSchema>;
export type MintEmbedJwtParsed = z.infer<typeof MintEmbedJwtSchema>;
export type VerifyEmbedJwtInput = z.infer<typeof VerifyEmbedJwtSchema>;
