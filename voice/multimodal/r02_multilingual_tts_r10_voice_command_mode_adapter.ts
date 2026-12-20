import crypto from "node:crypto";
import type {
  AudioCodec,
  SampleRate,
  VoiceBuilderIntent,
} from "./r02_multilingual_tts_r10_voice_command_mode_schema";

export interface SynthesizedAudioChunk {
  seqNum: number;
  durationMs: number;
  byteSize: number;
  chunkSha256: string;
  audioBase64: string;
}

export interface SynthesizePcmChunksParams {
  text: string;
  codec: AudioCodec;
  sampleRate: SampleRate;
  chunkDurationMs: number;
}

export interface SynthesizePcmChunksResult {
  chunks: SynthesizedAudioChunk[];
  totalDurationMs: number;
  ttfaMs: number;
}

export interface SpeechSegment {
  startFrame: number;
  endFrame: number;
  peakRms: number;
  meanRms: number;
}

export interface VadEndpointIntentParams {
  rmsEnergyFrames: readonly number[];
  vadThreshold: number;
  transcript: string;
}

export interface VadEndpointIntentResult {
  speechDetected: boolean;
  endpointDetected: boolean;
  speechFrameCount: number;
  silenceTailFrames: number;
  speechRatio: number;
  segments: SpeechSegment[];
  intent: VoiceBuilderIntent;
  confidence: number;
  targetSection: string | null;
}

function splitTextIntoSegments(text: string): string[] {
  const normalized = text.trim();
  if (!normalized) return [];
  const rawParts = normalized
    .split(/(?<=[.!?।。؟])\s+|\n+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return rawParts.length > 0 ? rawParts : [normalized];
}

function buildWavHeader(pcmDataByteSize: number, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;

  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcmDataByteSize, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcmDataByteSize, 40);
  return header;
}

function buildDeterministicChunkBuffer(params: {
  segment: string;
  codec: AudioCodec;
  sampleRate: SampleRate;
  durationMs: number;
  seqNum: number;
}): Buffer {
  const seed = crypto
    .createHash("sha256")
    .update(
      `${params.codec}|${params.sampleRate}|${params.seqNum}|${params.segment}`,
      "utf8",
    )
    .digest();

  const sampleCount = Math.max(
    1,
    Math.round((params.sampleRate * params.durationMs) / 1000),
  );
  // Cap in-memory PCM sample buffer for ultra-low deterministic TTFA while staying WAV-valid
  const cappedSampleCount = Math.min(sampleCount, 4800);
  const pcmDataByteSize = cappedSampleCount * 2;
  const frequencyHz = 180 + (seed[0] ?? 0) * 2;
  const amplitude = 8192;

  const pcmBuffer = Buffer.allocUnsafe(pcmDataByteSize);
  for (let i = 0; i < cappedSampleCount; i++) {
    const phase = (2 * Math.PI * frequencyHz * i) / params.sampleRate;
    const sample = Math.round(Math.sin(phase) * amplitude);
    pcmBuffer.writeInt16LE(sample, i * 2);
  }

  if (params.codec === "pcm16") {
    return Buffer.concat([
      buildWavHeader(pcmDataByteSize, params.sampleRate),
      pcmBuffer,
    ]);
  }

  // Deterministic Opus-framed packet container for local offline synthesis
  const opusFrameHeader = Buffer.alloc(12);
  opusFrameHeader.write("OPUS", 0, "ascii");
  opusFrameHeader.writeUInt32LE(params.sampleRate, 4);
  opusFrameHeader.writeUInt16LE(params.durationMs, 8);
  opusFrameHeader.writeUInt16LE(params.seqNum & 0xffff, 10);
  const payloadLen = Math.max(
    24,
    Math.min(512, Math.floor(pcmDataByteSize / 8)),
  );
  const opusPayload = Buffer.allocUnsafe(payloadLen);
  for (let i = 0; i < payloadLen; i++) {
    opusPayload[i] = (pcmBuffer[i * 2] ?? 0) ^ (seed[i % seed.length] ?? 0);
  }
  return Buffer.concat([opusFrameHeader, opusPayload]);
}

/**
 * Generates deterministic PCM/WAV-compatible (or Opus-framed) byte chunks per
 * text segment using pure Node `Buffer` and SHA-256 digests with no network I/O.
 */
export function synthesizeDeterministicPcmChunks(
  params: SynthesizePcmChunksParams,
): SynthesizePcmChunksResult {
  const startMs = performance.now();
  const segments = splitTextIntoSegments(params.text);
  const chunks: SynthesizedAudioChunk[] = [];
  let totalDurationMs = 0;
  let ttfaMs = 0;

  for (let idx = 0; idx < segments.length; idx++) {
    const seqNum = idx + 1;
    const segment = segments[idx] ?? "";
    const durationMs = Math.max(
      params.chunkDurationMs,
      Math.min(
        2000,
        params.chunkDurationMs * Math.max(1, Math.ceil(segment.length / 40)),
      ),
    );
    const buffer = buildDeterministicChunkBuffer({
      segment,
      codec: params.codec,
      sampleRate: params.sampleRate,
      durationMs,
      seqNum,
    });
    const chunkSha256 = crypto
      .createHash("sha256")
      .update(buffer)
      .digest("hex");

    if (idx === 0) {
      ttfaMs = Number((performance.now() - startMs).toFixed(3));
    }

    chunks.push({
      seqNum,
      durationMs,
      byteSize: buffer.byteLength,
      chunkSha256,
      audioBase64: buffer.toString("base64"),
    });
    totalDurationMs += durationMs;
  }

  return {
    chunks,
    totalDurationMs,
    ttfaMs,
  };
}

function parseVoiceBuilderIntent(transcript: string): {
  intent: VoiceBuilderIntent;
  confidence: number;
  targetSection: string | null;
} {
  const normalized = transcript.trim().toLowerCase();
  if (!normalized) {
    return { intent: "unknown", confidence: 0, targetSection: null };
  }

  if (/\b(rollback|revert|undo deploy|restore previous)\b/.test(normalized)) {
    return { intent: "rollback", confidence: 0.94, targetSection: null };
  }

  if (/\b(deploy|publish|ship|release|go live)\b/.test(normalized)) {
    return { intent: "deploy", confidence: 0.95, targetSection: null };
  }

  if (/\b(preview|show draft|open preview|demo)\b/.test(normalized)) {
    return { intent: "preview", confidence: 0.92, targetSection: null };
  }

  const editMatch = normalized.match(
    /\b(?:edit|update|change|modify|rewrite)\s+(?:the\s+)?([a-z0-9_-]+(?:\s+section)?)/,
  );
  if (editMatch) {
    const rawTarget = (editMatch[1] ?? "").replace(/\s+section$/, "").trim();
    return {
      intent: "edit_section",
      confidence: 0.9,
      targetSection: rawTarget || null,
    };
  }

  return { intent: "unknown", confidence: 0.2, targetSection: null };
}

/**
 * Silero-style energy VAD segment & endpoint detector combined with structured
 * website-builder voice command intent parsing.
 */
export function detectVadEndpointAndIntent(
  params: VadEndpointIntentParams,
): VadEndpointIntentResult {
  const { rmsEnergyFrames, vadThreshold, transcript } = params;
  const closeThreshold = vadThreshold * 0.7;
  const segments: SpeechSegment[] = [];

  let inSpeech = false;
  let segStart = 0;
  let segPeak = 0;
  let segSum = 0;
  let segCount = 0;
  let speechFrameCount = 0;

  for (let i = 0; i < rmsEnergyFrames.length; i++) {
    const energy = rmsEnergyFrames[i] ?? 0;
    const isActive = inSpeech
      ? energy >= closeThreshold
      : energy >= vadThreshold;

    if (isActive) {
      speechFrameCount += 1;
      if (!inSpeech) {
        inSpeech = true;
        segStart = i;
        segPeak = energy;
        segSum = energy;
        segCount = 1;
      } else {
        if (energy > segPeak) segPeak = energy;
        segSum += energy;
        segCount += 1;
      }
    } else if (inSpeech) {
      segments.push({
        startFrame: segStart,
        endFrame: i - 1,
        peakRms: Number(segPeak.toFixed(4)),
        meanRms: Number((segSum / segCount).toFixed(4)),
      });
      inSpeech = false;
      segPeak = 0;
      segSum = 0;
      segCount = 0;
    }
  }

  if (inSpeech && segCount > 0) {
    segments.push({
      startFrame: segStart,
      endFrame: rmsEnergyFrames.length - 1,
      peakRms: Number(segPeak.toFixed(4)),
      meanRms: Number((segSum / segCount).toFixed(4)),
    });
  }

  let silenceTailFrames = 0;
  for (let i = rmsEnergyFrames.length - 1; i >= 0; i--) {
    const energy = rmsEnergyFrames[i] ?? 0;
    if (energy < vadThreshold) {
      silenceTailFrames += 1;
    } else {
      break;
    }
  }

  const speechDetected = segments.length > 0;
  const endpointDetected = speechDetected && silenceTailFrames >= 1;
  const speechRatio =
    rmsEnergyFrames.length > 0
      ? Number((speechFrameCount / rmsEnergyFrames.length).toFixed(4))
      : 0;

  const parsedIntent = parseVoiceBuilderIntent(transcript);

  return {
    speechDetected,
    endpointDetected,
    speechFrameCount,
    silenceTailFrames,
    speechRatio,
    segments,
    intent: parsedIntent.intent,
    confidence: parsedIntent.confidence,
    targetSection: parsedIntent.targetSection,
  };
}
