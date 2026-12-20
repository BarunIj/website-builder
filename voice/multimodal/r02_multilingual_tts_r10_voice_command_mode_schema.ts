import { z } from "zod";

export const FEATURE_ID = "R36-F29";
export const CONTRACT_ID = "OWN-09";
export const CONTRACT_VERSION = "contracts.audio.tts.http.v1";
export const CLOUD_EVENT_TYPE =
  "com.atelier.r36.r02_multilingual_tts_r10_voice_command_mode.v1";
export const EVENT_SOURCE = "/voice/multimodal/r36-f29";
export const MAX_TTFA_MS = 220;

export const SUPPORTED_LANGUAGES = [
  "en-US",
  "hi-IN",
  "es-ES",
  "fr-FR",
  "de-DE",
  "ja-JP",
  "ar-SA",
] as const;

export const SupportedLanguageSchema = z.enum(SUPPORTED_LANGUAGES);
export type SupportedLanguage = z.infer<typeof SupportedLanguageSchema>;

export const AudioCodecSchema = z.enum(["pcm16", "opus"]);
export type AudioCodec = z.infer<typeof AudioCodecSchema>;

export const SampleRateSchema = z.union([
  z.literal(16000),
  z.literal(24000),
  z.literal(48000),
]);
export type SampleRate = z.infer<typeof SampleRateSchema>;

export const VoiceSessionStatusSchema = z.enum([
  "active",
  "paused",
  "closed",
  "error",
]);
export type VoiceSessionStatus = z.infer<typeof VoiceSessionStatusSchema>;

export const VoiceBuilderIntentSchema = z.enum([
  "deploy",
  "rollback",
  "preview",
  "edit_section",
  "unknown",
]);
export type VoiceBuilderIntent = z.infer<typeof VoiceBuilderIntentSchema>;

export const VoiceSessionCreateSchema = z.object({
  language: SupportedLanguageSchema,
  voiceId: z.string().trim().min(1).max(128),
  codec: AudioCodecSchema.default("pcm16"),
  sampleRate: SampleRateSchema.default(24000),
  vadThreshold: z.number().min(0.1).max(0.95).default(0.5),
});
export type VoiceSessionCreateInput = z.infer<typeof VoiceSessionCreateSchema>;

export const VoiceSessionPatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: VoiceSessionStatusSchema.optional(),
  language: SupportedLanguageSchema.optional(),
  vadThreshold: z.number().min(0.1).max(0.95).optional(),
});
export type VoiceSessionPatchInput = z.infer<typeof VoiceSessionPatchSchema>;

export const SynthesizeTtsSchema = z.object({
  sessionId: z.string().trim().min(1),
  text: z.string().trim().min(1).max(2000),
  chunkDurationMs: z.number().int().min(20).max(500).default(100),
});
export type SynthesizeTtsInput = z.infer<typeof SynthesizeTtsSchema>;

export const VoiceCommandDetectSchema = z.object({
  sessionId: z.string().trim().min(1),
  rmsEnergyFrames: z.array(z.number().min(0).max(1)).min(1),
  transcript: z.string(),
});
export type VoiceCommandDetectInput = z.infer<typeof VoiceCommandDetectSchema>;

export interface VoiceSessionPayload {
  language: SupportedLanguage;
  voiceId: string;
  codec: AudioCodec;
  sampleRate: SampleRate;
  vadThreshold: number;
  lastIntent: VoiceBuilderIntent | null;
  lastTtfaMs: number | null;
  totalChunksSynthesized: number;
}
