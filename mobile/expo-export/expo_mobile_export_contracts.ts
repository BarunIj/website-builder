import { z } from "zod";

export const DEFAULT_ALLOWED_NATIVE_MODULES = [
  "expo-camera",
  "expo-haptics",
  "expo-location",
  "expo-notifications",
  "expo-secure-store",
  "expo-status-bar",
  "react-native-reanimated",
  "react-native-safe-area-context",
] as const;

export const ExpoPlatformSchema = z.enum(["ios", "android"]);
export type ExpoPlatform = z.infer<typeof ExpoPlatformSchema>;

export const ExpoConfigStatusSchema = z.enum(["active", "paused", "archived"]);
export type ExpoConfigStatus = z.infer<typeof ExpoConfigStatusSchema>;

export const CreateExpoMobileConfigSchema = z.object({
  name: z.string().trim().min(1).max(120),
  appSlug: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(
      /^[a-z0-9][a-z0-9-_]*$/,
      "appSlug must be lowercase alphanumeric with hyphens or underscores",
    ),
  expoSdkVersion: z.string().trim().min(1).max(32).default("52.0.0"),
  platforms: z
    .array(ExpoPlatformSchema)
    .min(1)
    .max(2)
    .default(["ios", "android"]),
  allowedNativeModules: z
    .array(z.string().trim().min(1).max(120))
    .max(64)
    .default([...DEFAULT_ALLOWED_NATIVE_MODULES]),
  qrPreviewHost: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .default("exp://127.0.0.1:8081"),
});

export type CreateExpoMobileConfigInput = z.input<
  typeof CreateExpoMobileConfigSchema
>;

export const UpdateExpoMobileConfigSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  appSlug: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(
      /^[a-z0-9][a-z0-9-_]*$/,
      "appSlug must be lowercase alphanumeric with hyphens or underscores",
    )
    .optional(),
  expoSdkVersion: z.string().trim().min(1).max(32).optional(),
  platforms: z.array(ExpoPlatformSchema).min(1).max(2).optional(),
  allowedNativeModules: z
    .array(z.string().trim().min(1).max(120))
    .max(64)
    .optional(),
  qrPreviewHost: z.string().trim().min(1).max(256).optional(),
  status: ExpoConfigStatusSchema.optional(),
  expectedVersion: z.number().int().positive(),
});

export type UpdateExpoMobileConfigInput = z.input<
  typeof UpdateExpoMobileConfigSchema
>;

export const ExpoScreenSourceSchema = z.object({
  name: z.string().trim().min(1).max(120),
  jsxSource: z.string().min(1).max(200_000),
});

export type ExpoScreenSource = z.infer<typeof ExpoScreenSourceSchema>;

export const ExportExpoAppSchema = z.object({
  screens: z.array(ExpoScreenSourceSchema).min(1).max(30),
  requestedNativeModules: z
    .array(z.string().trim().min(1).max(120))
    .max(64)
    .default([]),
  strictAllowlist: z.boolean().default(true),
});

export type ExportExpoAppInput = z.input<typeof ExportExpoAppSchema>;

export interface ExpoMobileConfigPayload {
  name: string;
  appSlug: string;
  expoSdkVersion: string;
  platforms: ExpoPlatform[];
  allowedNativeModules: string[];
  qrPreviewHost: string;
}

export interface MappedExpoScreen {
  name: string;
  reactNativeSource: string;
  replacementsCount: number;
  sourceSha256: string;
}

export class ExpoMobileExportNotFoundError extends Error {
  readonly code = "EXPO_MOBILE_EXPORT_NOT_FOUND";
  readonly statusCode = 404;

  constructor(id: string) {
    super(`Expo mobile export config '${id}' was not found for this tenant.`);
    this.name = "ExpoMobileExportNotFoundError";
  }
}

export class ExpoMobileExportValidationError extends Error {
  readonly code = "EXPO_MOBILE_EXPORT_VALIDATION_ERROR";
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "ExpoMobileExportValidationError";
  }
}
