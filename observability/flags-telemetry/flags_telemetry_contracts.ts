import { z } from "zod";

export const SdkTargetSchema = z.enum(["r16_flags", "r07_telemetry", "both"]);
export type SdkTarget = z.infer<typeof SdkTargetSchema>;

export const CreateFlagsTelemetryConfigSchema = z.object({
  name: z.string().trim().min(1).max(120),
  appId: z.string().trim().min(1).max(120).default("default-app"),
  sdkTarget: SdkTargetSchema.default("both"),
  r16FlagSdkKey: z.string().trim().max(256).optional(),
  r07TelemetryEndpoint: z.string().trim().max(512).optional(),
  privacyFirstBeacons: z.boolean().default(true),
  stripPiiFields: z
    .array(z.string().trim().min(1).max(64))
    .max(32)
    .default(["email", "ip", "phone", "ssn"]),
  defaultFlags: z.record(z.string(), z.boolean()).default({}),
});

export type CreateFlagsTelemetryConfigInput = z.input<
  typeof CreateFlagsTelemetryConfigSchema
>;

export const UpdateFlagsTelemetryConfigSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  sdkTarget: SdkTargetSchema.optional(),
  r16FlagSdkKey: z.string().trim().max(256).nullable().optional(),
  r07TelemetryEndpoint: z.string().trim().max(512).nullable().optional(),
  privacyFirstBeacons: z.boolean().optional(),
  stripPiiFields: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  defaultFlags: z.record(z.string(), z.boolean()).optional(),
  status: z.enum(["active", "paused", "archived"]).optional(),
  expectedVersion: z.number().int().positive(),
});

export type UpdateFlagsTelemetryConfigInput = z.input<
  typeof UpdateFlagsTelemetryConfigSchema
>;

export const SourceFileSchema = z.object({
  path: z.string().trim().min(1).max(260),
  content: z.string().min(1).max(100_000),
});

export const InjectTelemetrySchema = z.object({
  entryFiles: z.array(SourceFileSchema).min(1).max(50),
  injectPrivacyBeacon: z.boolean().optional(),
  simulateProviderOutage: z.boolean().default(false),
});

export type InjectTelemetryInput = z.input<typeof InjectTelemetrySchema>;

export interface FlagsTelemetryPayload {
  name: string;
  appId: string;
  sdkTarget: SdkTarget;
  r16FlagSdkKeyPresent: boolean;
  r16FlagSdkKeyHash: string | null;
  r07TelemetryEndpoint: string | null;
  privacyFirstBeacons: boolean;
  stripPiiFields: string[];
  defaultFlags: Record<string, boolean>;
}

export interface InstrumentedFileArtifact {
  path: string;
  injectedImports: string[];
  noopStubInjected: boolean;
  privacyBeaconWired: boolean;
  instrumentedContent: string;
  contentSha256: string;
}

export interface FlagsTelemetryErrorDetails {
  code: string;
  statusCode: number;
}

export class FlagsTelemetryNotFoundError extends Error {
  readonly code = "FLAGS_TELEMETRY_NOT_FOUND";
  readonly statusCode = 404;

  constructor(id: string) {
    super(`Flags & telemetry config '${id}' was not found for this tenant.`);
    this.name = "FlagsTelemetryNotFoundError";
  }
}

export class FlagsTelemetryValidationError extends Error {
  readonly code = "FLAGS_TELEMETRY_VALIDATION_ERROR";
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "FlagsTelemetryValidationError";
  }
}
