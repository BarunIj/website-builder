import { z } from "zod";

export const F38_FEATURE_ID = "R36-F38";
export const F38_CONTRACT = "contracts.ui.webshell.npm.v1";
export const F38_CLOUD_EVENT_TYPE =
  "com.atelier.r36.standalone_web_application.v1";

export const WEB_SESSION_ROUTES = [
  "/projects",
  "/studio",
  "/studio/db",
  "/studio/deploy",
  "/settings",
] as const;

export const WEB_SESSION_THEMES = ["light", "dark", "system"] as const;

export const WEB_SESSION_STATUSES = ["active", "paused", "archived"] as const;

export type WebSessionRoute = (typeof WEB_SESSION_ROUTES)[number];
export type WebSessionTheme = (typeof WEB_SESSION_THEMES)[number];
export type WebSessionStatus = (typeof WEB_SESSION_STATUSES)[number];

export const WebSessionCreateSchema = z.object({
  userId: z.string().min(1).max(128),
  activeRoute: z.enum(WEB_SESSION_ROUTES).default("/projects"),
  theme: z.enum(WEB_SESSION_THEMES).default("system"),
  commandPaletteEnabled: z.boolean().default(true),
  onboardingStep: z.number().int().min(0).max(5).default(0),
  ssoProvider: z.string().min(1).max(64).optional(),
});

export const WebSessionPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(WEB_SESSION_STATUSES).optional(),
  activeRoute: z.enum(WEB_SESSION_ROUTES).optional(),
  onboardingStep: z.number().int().min(0).max(5).optional(),
});

export const BootstrapSessionSchema = z.object({
  sessionId: z.string().min(1).max(128).optional(),
  featureFlags: z.record(z.string(), z.boolean()).optional(),
});

export type WebSessionCreateInput = z.infer<typeof WebSessionCreateSchema>;
export type WebSessionPatchInput = z.infer<typeof WebSessionPatchSchema>;
export type BootstrapSessionInput = z.infer<typeof BootstrapSessionSchema>;
