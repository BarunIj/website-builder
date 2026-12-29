import { websiteBuilderAudioMediaSessionsF29 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  DrizzleVoiceChunkRepository,
  OptimisticLockError,
  type FeatureStateRow,
  type ProdDb,
  type VoiceChunkRow,
} from "../../src/server/prod/db_repositories";
import {
  TenantCircuitBreaker,
  buildCloudEvent,
  formatSseStream,
  sha256Checksum,
  type CloudEventEnvelope,
} from "../../src/server/prod/runtime_primitives";
import {
  detectVadEndpointAndIntent,
  synthesizeDeterministicPcmChunks,
  type SynthesizedAudioChunk,
  type VadEndpointIntentResult,
} from "./r02_multilingual_tts_r10_voice_command_mode_adapter";
import {
  CLOUD_EVENT_TYPE,
  EVENT_SOURCE,
  FEATURE_ID,
  MAX_TTFA_MS,
  SynthesizeTtsSchema,
  VoiceCommandDetectSchema,
  VoiceSessionCreateSchema,
  VoiceSessionPatchSchema,
  type SynthesizeTtsInput,
  type VoiceCommandDetectInput,
  type VoiceSessionCreateInput,
  type VoiceSessionPatchInput,
  type VoiceSessionPayload,
  type VoiceSessionStatus,
} from "./r02_multilingual_tts_r10_voice_command_mode_schema";

export interface VoiceSessionView {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  status: VoiceSessionStatus;
  version: number;
  auditChecksum: string;
  payload: VoiceSessionPayload;
  createdAt: number;
  updatedAt: number;
}

export interface CreateSessionResult {
  session: VoiceSessionView;
  deduplicated: boolean;
  event: CloudEventEnvelope;
}

export interface UpdateSessionResult {
  session: VoiceSessionView;
  event: CloudEventEnvelope;
}

export interface SynthesizeTtsResult {
  sessionId: string;
  language: VoiceSessionPayload["language"];
  codec: VoiceSessionPayload["codec"];
  sampleRate: VoiceSessionPayload["sampleRate"];
  chunks: SynthesizedAudioChunk[];
  persistedChunks: VoiceChunkRow[];
  totalDurationMs: number;
  ttfaMs: number;
  event: CloudEventEnvelope;
}

export interface ProcessVoiceCommandResult extends VadEndpointIntentResult {
  sessionId: string;
  event: CloudEventEnvelope;
}

export class CircuitBreakerOpenError extends Error {
  readonly code = "CIRCUIT_BREAKER_OPEN";
  constructor(tenantId: string) {
    super(`Circuit breaker is open for tenant ${tenantId}.`);
  }
}

export interface R02TtsR10VoiceServiceOptions {
  db: ProdDb;
  circuitBreaker?: TenantCircuitBreaker;
}

type FeatureRepoTableArg = ConstructorParameters<
  typeof DrizzleFeatureStateRepository
>[1];

function toSessionView(row: FeatureStateRow): VoiceSessionView {
  const payload = JSON.parse(row.payloadJson) as VoiceSessionPayload;
  return {
    id: row.id,
    tenantId: row.tenantId,
    idempotencyKey: row.idempotencyKey,
    status: row.status as VoiceSessionStatus,
    version: row.version,
    auditChecksum: row.auditChecksum,
    payload,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class R02TtsR10VoiceService {
  private readonly sessionRepo: DrizzleFeatureStateRepository;
  private readonly chunkRepo: DrizzleVoiceChunkRepository;
  private readonly usageLedger: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly eventLog = new Map<string, CloudEventEnvelope[]>();

  constructor(options: R02TtsR10VoiceServiceOptions) {
    this.sessionRepo = new DrizzleFeatureStateRepository(
      options.db,
      websiteBuilderAudioMediaSessionsF29 as unknown as FeatureRepoTableArg,
    );
    this.chunkRepo = new DrizzleVoiceChunkRepository(options.db);
    this.usageLedger = new DrizzleUsageLedgerRepository(options.db);
    this.circuitBreaker = options.circuitBreaker ?? new TenantCircuitBreaker();
  }

  private streamKey(tenantId: string, sessionId: string): string {
    return `${tenantId}:${sessionId}`;
  }

  private emitEvent<T>(
    tenantId: string,
    sessionId: string,
    data: T,
  ): CloudEventEnvelope<T> {
    const envelope = buildCloudEvent({
      type: CLOUD_EVENT_TYPE,
      source: EVENT_SOURCE,
      subject: `${tenantId}/${sessionId}`,
      data,
    });
    const key = this.streamKey(tenantId, sessionId);
    const existing = this.eventLog.get(key) ?? [];
    existing.push(envelope);
    this.eventLog.set(key, existing);
    return envelope;
  }

  private assertCircuitClosed(tenantId: string): void {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new CircuitBreakerOpenError(tenantId);
    }
  }

  createSession(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    rawInput: VoiceSessionCreateInput,
  ): CreateSessionResult {
    const startMs = Date.now();
    const input = VoiceSessionCreateSchema.parse(rawInput);

    const payload: VoiceSessionPayload = {
      language: input.language,
      voiceId: input.voiceId,
      codec: input.codec,
      sampleRate: input.sampleRate,
      vadThreshold: input.vadThreshold,
      lastIntent: null,
      lastTtfaMs: null,
      totalChunksSynthesized: 0,
    };

    const { row, deduplicated } = this.sessionRepo.create({
      tenantId,
      idempotencyKey,
      status: "active",
      payload,
    });

    const session = toSessionView(row);
    const event = this.emitEvent(tenantId, session.id, {
      action: deduplicated ? "session.deduplicated" : "session.created",
      sessionId: session.id,
      tenantId,
      language: session.payload.language,
      codec: session.payload.codec,
      sampleRate: session.payload.sampleRate,
      checksum: session.auditChecksum,
    });

    this.usageLedger.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: "create_session",
      units: deduplicated ? 0 : 1,
      latencyMs: Math.max(0, Date.now() - startMs),
      statusCode: deduplicated ? 200 : 201,
    });

    return { session, deduplicated, event };
  }

  getSession(tenantId: string, id: string): VoiceSessionView | null {
    const row = this.sessionRepo.findById(tenantId, id);
    return row ? toSessionView(row) : null;
  }

  listSessions(tenantId: string, limit = 50): VoiceSessionView[] {
    return this.sessionRepo.listByTenant(tenantId, limit).map(toSessionView);
  }

  updateSession(
    tenantId: string,
    actorId: string,
    id: string,
    rawPatch: VoiceSessionPatchInput,
  ): UpdateSessionResult | null {
    const startMs = Date.now();
    const patch = VoiceSessionPatchSchema.parse(rawPatch);
    const current = this.sessionRepo.findById(tenantId, id);
    if (!current) return null;

    if (current.version !== patch.expectedVersion) {
      throw new OptimisticLockError(patch.expectedVersion, current.version);
    }

    const currentPayload = JSON.parse(
      current.payloadJson,
    ) as VoiceSessionPayload;
    const nextPayload: VoiceSessionPayload = {
      ...currentPayload,
      language: patch.language ?? currentPayload.language,
      vadThreshold: patch.vadThreshold ?? currentPayload.vadThreshold,
    };

    const updated = this.sessionRepo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: patch.expectedVersion,
      status: patch.status,
      payload: nextPayload,
    });
    if (!updated) return null;

    const session = toSessionView(updated);
    const event = this.emitEvent(tenantId, session.id, {
      action: "session.updated",
      sessionId: session.id,
      tenantId,
      version: session.version,
      status: session.status,
      language: session.payload.language,
    });

    this.usageLedger.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: "update_session",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startMs),
      statusCode: 200,
    });

    return { session, event };
  }

  softDeleteSession(
    tenantId: string,
    actorId: string,
    id: string,
  ): { deleted: boolean } {
    const startMs = Date.now();
    const deleted = this.sessionRepo.softDelete({ tenantId, id });
    if (deleted) {
      this.emitEvent(tenantId, id, {
        action: "session.deleted",
        sessionId: id,
        tenantId,
      });
    }
    this.usageLedger.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: "delete_session",
      units: deleted ? 1 : 0,
      latencyMs: Math.max(0, Date.now() - startMs),
      statusCode: deleted ? 200 : 404,
    });
    return { deleted };
  }

  synthesizeTts(
    tenantId: string,
    actorId: string,
    rawInput: SynthesizeTtsInput,
  ): SynthesizeTtsResult {
    const startMs = Date.now();
    this.assertCircuitClosed(tenantId);

    const input = SynthesizeTtsSchema.parse(rawInput);
    const row = this.sessionRepo.findById(tenantId, input.sessionId);
    if (!row) {
      throw new Error(`Voice session not found: ${input.sessionId}`);
    }

    const payload = JSON.parse(row.payloadJson) as VoiceSessionPayload;
    try {
      const synthesized = synthesizeDeterministicPcmChunks({
        text: input.text,
        codec: payload.codec,
        sampleRate: payload.sampleRate,
        chunkDurationMs: input.chunkDurationMs,
      });

      if (synthesized.ttfaMs >= MAX_TTFA_MS) {
        throw new Error(
          `TTS TTFA SLA exceeded: ${synthesized.ttfaMs}ms >= ${MAX_TTFA_MS}ms`,
        );
      }

      const persistedChunks: VoiceChunkRow[] = synthesized.chunks.map(
        (chunk, idx) =>
          this.chunkRepo.appendChunk({
            tenantId,
            sessionId: input.sessionId,
            seqNum: payload.totalChunksSynthesized + idx + 1,
            codec: payload.codec,
            sampleRate: payload.sampleRate,
            durationMs: chunk.durationMs,
            chunkSha256: chunk.chunkSha256,
            byteSize: chunk.byteSize,
          }),
      );

      this.sessionRepo.updateWithOptimisticLock({
        tenantId,
        id: row.id,
        expectedVersion: row.version,
        payload: {
          ...payload,
          lastTtfaMs: synthesized.ttfaMs,
          totalChunksSynthesized:
            payload.totalChunksSynthesized + persistedChunks.length,
        },
      });

      const digest = sha256Checksum(persistedChunks.map((c) => c.chunkSha256));
      const event = this.emitEvent(tenantId, input.sessionId, {
        action: "tts.synthesized",
        sessionId: input.sessionId,
        tenantId,
        language: payload.language,
        codec: payload.codec,
        sampleRate: payload.sampleRate,
        chunkCount: persistedChunks.length,
        totalDurationMs: synthesized.totalDurationMs,
        ttfaMs: synthesized.ttfaMs,
        digest,
      });

      this.circuitBreaker.recordSuccess(tenantId);
      this.usageLedger.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID,
        operation: "synthesize_tts",
        units: persistedChunks.length,
        latencyMs: Math.max(0, Date.now() - startMs),
        statusCode: 200,
      });

      return {
        sessionId: input.sessionId,
        language: payload.language,
        codec: payload.codec,
        sampleRate: payload.sampleRate,
        chunks: synthesized.chunks,
        persistedChunks,
        totalDurationMs: synthesized.totalDurationMs,
        ttfaMs: synthesized.ttfaMs,
        event,
      };
    } catch (error) {
      this.circuitBreaker.recordFailure(tenantId);
      this.usageLedger.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID,
        operation: "synthesize_tts",
        units: 0,
        latencyMs: Math.max(0, Date.now() - startMs),
        statusCode: 500,
      });
      throw error;
    }
  }

  processVoiceCommand(
    tenantId: string,
    actorId: string,
    rawInput: VoiceCommandDetectInput,
  ): ProcessVoiceCommandResult {
    const startMs = Date.now();
    this.assertCircuitClosed(tenantId);

    const input = VoiceCommandDetectSchema.parse(rawInput);
    const row = this.sessionRepo.findById(tenantId, input.sessionId);
    if (!row) {
      throw new Error(`Voice session not found: ${input.sessionId}`);
    }

    const payload = JSON.parse(row.payloadJson) as VoiceSessionPayload;
    const detection = detectVadEndpointAndIntent({
      rmsEnergyFrames: input.rmsEnergyFrames,
      vadThreshold: payload.vadThreshold,
      transcript: input.transcript,
    });

    this.sessionRepo.updateWithOptimisticLock({
      tenantId,
      id: row.id,
      expectedVersion: row.version,
      payload: {
        ...payload,
        lastIntent: detection.intent,
      },
    });

    const event = this.emitEvent(tenantId, input.sessionId, {
      action: "voice.command.detected",
      sessionId: input.sessionId,
      tenantId,
      intent: detection.intent,
      endpointDetected: detection.endpointDetected,
      speechDetected: detection.speechDetected,
      targetSection: detection.targetSection,
    });

    this.circuitBreaker.recordSuccess(tenantId);
    this.usageLedger.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: "process_voice_command",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startMs),
      statusCode: 200,
    });

    return {
      sessionId: input.sessionId,
      ...detection,
      event,
    };
  }

  listChunks(tenantId: string, sessionId: string): VoiceChunkRow[] {
    const session = this.sessionRepo.findById(tenantId, sessionId);
    if (!session) return [];
    return this.chunkRepo.listBySession(tenantId, sessionId);
  }

  streamSse(tenantId: string, id: string): string {
    const session = this.sessionRepo.findById(tenantId, id);
    if (!session) {
      throw new Error(`Voice session not found: ${id}`);
    }
    const events = this.eventLog.get(this.streamKey(tenantId, id)) ?? [];
    return formatSseStream(
      events.map((envelope) => ({
        id: envelope.id,
        event: envelope.type,
        data: envelope,
      })),
    );
  }
}
