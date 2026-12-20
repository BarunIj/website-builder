import { z } from "zod";

export const CloneSourceKindSchema = z.enum(["screenshot", "figma_frame"]);
export type CloneSourceKind = z.infer<typeof CloneSourceKindSchema>;

export const CreateScreenshotCloneConfigSchema = z.object({
  name: z.string().trim().min(1).max(120),
  appId: z.string().trim().min(1).max(120).default("default-app"),
  minSsimThreshold: z.number().min(0.5).max(1.0).default(0.88),
  normalizeAbsoluteCssToFlexGrid: z.boolean().default(true),
  bindR05WebstudioTokens: z.boolean().default(true),
  bindR17BrandTokens: z.boolean().default(true),
  localImageProcessingOnly: z.boolean().default(true),
});

export type CreateScreenshotCloneConfigInput = z.input<
  typeof CreateScreenshotCloneConfigSchema
>;

export const UpdateScreenshotCloneConfigSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  minSsimThreshold: z.number().min(0.5).max(1.0).optional(),
  normalizeAbsoluteCssToFlexGrid: z.boolean().optional(),
  bindR05WebstudioTokens: z.boolean().optional(),
  bindR17BrandTokens: z.boolean().optional(),
  status: z.enum(["active", "paused", "archived"]).optional(),
  expectedVersion: z.number().int().positive(),
});

export type UpdateScreenshotCloneConfigInput = z.input<
  typeof UpdateScreenshotCloneConfigSchema
>;

export const DetectedNodeSchema = z.object({
  id: z.string().trim().min(1).max(64),
  tag: z.enum([
    "section",
    "header",
    "nav",
    "div",
    "button",
    "img",
    "form",
    "text",
  ]),
  rawCss: z.string().max(1000).default(""),
  label: z.string().max(160).optional(),
});

export const CloneFromVisualSchema = z.object({
  sourceKind: CloneSourceKindSchema.default("screenshot"),
  imageBase64OrRef: z.string().trim().min(1).max(200_000),
  viewportWidth: z.number().int().min(320).max(3840).default(1440),
  viewportHeight: z.number().int().min(480).max(4096).default(900),
  detectedNodes: z.array(DetectedNodeSchema).min(1).max(200),
  observedSsimScore: z.number().min(0).max(1).default(0.92),
  remoteUploadRequested: z.boolean().default(false),
});

export type CloneFromVisualInput = z.input<typeof CloneFromVisualSchema>;

export interface ScreenshotClonePayload {
  name: string;
  appId: string;
  minSsimThreshold: number;
  normalizeAbsoluteCssToFlexGrid: boolean;
  bindR05WebstudioTokens: boolean;
  bindR17BrandTokens: boolean;
  localImageProcessingOnly: boolean;
}

export interface EmittedAstComponentNode {
  id: string;
  tag: string;
  normalizedClasses: string[];
  hadAbsolutePositioning: boolean;
  tokenBindings: string[];
}

export class ScreenshotCloneNotFoundError extends Error {
  readonly code = "SCREENSHOT_CLONE_NOT_FOUND";
  readonly statusCode = 404;

  constructor(id: string) {
    super(`Screenshot clone config '${id}' was not found for this tenant.`);
    this.name = "ScreenshotCloneNotFoundError";
  }
}

export class ScreenshotCloneValidationError extends Error {
  readonly code = "SCREENSHOT_CLONE_VALIDATION_ERROR";
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "ScreenshotCloneValidationError";
  }
}
