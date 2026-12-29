import { beforeEach, describe, expect, it } from "vitest";
import {
  OptimisticLockError,
  createProdSqliteDb,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import { synthesizeDeterministicPcmChunks } from "./r02_multilingual_tts_r10_voice_command_mode_adapter";
import {
  CLOUD_EVENT_TYPE,
  MAX_TTFA_MS,
} from "./r02_multilingual_tts_r10_voice_command_mode_schema";
import {
  CircuitBreakerOpenError,
  R02TtsR10VoiceService,
} from "./r02_multilingual_tts_r10_voice_command_mode_service";

describe("R36-F29 R02 Multilingual TTS & R10 Voice Command Mode", () => {
  let db: ProdDb;
  let circuitBreaker: TenantCircuitBreaker;
  let service: R02TtsR10VoiceService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    circuitBreaker = new TenantCircuitBreaker(2, 30_000, 30_000);
    service = new R02TtsR10VoiceService({ db, circuitBreaker });
  });

  it("handles session CRUD lifecycle and idempotency deduplication", () => {
    const created = service.createSession("tenant-a", "actor-1", "idem-001", {
      language: "en-US",
      voiceId: "voice-aria",
      codec: "pcm16",
      sampleRate: 24000,
      vadThreshold: 0.5,
    });
    expect(created.deduplicated).toBe(false);
    expect(created.session.version).toBe(1);
    expect(created.session.status).toBe("active");

    const duplicate = service.createSession("tenant-a", "actor-1", "idem-001", {
      language: "hi-IN",
      voiceId: "voice-other",
      codec: "opus",
      sampleRate: 16000,
      vadThreshold: 0.6,
    });
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.session.id).toBe(created.session.id);
    expect(duplicate.session.payload.language).toBe("en-US");

    const fetched = service.getSession("tenant-a", created.session.id);
    expect(fetched?.id).toBe(created.session.id);
    expect(service.listSessions("tenant-a")).toHaveLength(1);

    const updated = service.updateSession(
      "tenant-a",
      "actor-1",
      created.session.id,
      {
        expectedVersion: 1,
        language: "hi-IN",
        status: "paused",
        vadThreshold: 0.65,
      },
    );
    expect(updated?.session.version).toBe(2);
    expect(updated?.session.status).toBe("paused");
    expect(updated?.session.payload.language).toBe("hi-IN");
    expect(updated?.session.payload.vadThreshold).toBe(0.65);

    const removed = service.softDeleteSession(
      "tenant-a",
      "actor-1",
      created.session.id,
    );
    expect(removed).toEqual({ deleted: true });
    expect(service.getSession("tenant-a", created.session.id)).toBeNull();
  });

  it("synthesizes deterministic multilingual TTS chunks, persists them, and meets < 220ms TTFA", () => {
    const { session } = service.createSession(
      "tenant-a",
      "actor-1",
      "idem-tts-1",
      {
        language: "hi-IN",
        voiceId: "voice-kavya",
        codec: "pcm16",
        sampleRate: 24000,
        vadThreshold: 0.45,
      },
    );

    const text = "नमस्ते दुनिया। वेबसाइट अब लाइव है!";
    const result = service.synthesizeTts("tenant-a", "actor-1", {
      sessionId: session.id,
      text,
      chunkDurationMs: 100,
    });

    expect(result.chunks.length).toBeGreaterThanOrEqual(2);
    expect(result.persistedChunks).toHaveLength(result.chunks.length);
    expect(result.ttfaMs).toBeLessThan(MAX_TTFA_MS);
    expect(result.event.type).toBe(CLOUD_EVENT_TYPE);

    const repeat = synthesizeDeterministicPcmChunks({
      text,
      codec: "pcm16",
      sampleRate: 24000,
      chunkDurationMs: 100,
    });
    expect(repeat.chunks.map((c) => c.chunkSha256)).toEqual(
      result.chunks.map((c) => c.chunkSha256),
    );

    const listed = service.listChunks("tenant-a", session.id);
    expect(listed).toHaveLength(result.chunks.length);
    expect(listed[0]?.seqNum).toBe(1);
    expect(listed[0]?.chunkSha256).toBe(result.chunks[0]?.chunkSha256);
  });

  it("detects VAD speech endpoints and routes voice builder intents", () => {
    const { session } = service.createSession(
      "tenant-a",
      "actor-1",
      "idem-vad-1",
      {
        language: "en-US",
        voiceId: "voice-aria",
        codec: "opus",
        sampleRate: 48000,
        vadThreshold: 0.5,
      },
    );

    const deployRes = service.processVoiceCommand("tenant-a", "actor-1", {
      sessionId: session.id,
      rmsEnergyFrames: [0.05, 0.1, 0.65, 0.82, 0.71, 0.12, 0.04],
      transcript: "Please deploy the site now",
    });
    expect(deployRes.speechDetected).toBe(true);
    expect(deployRes.endpointDetected).toBe(true);
    expect(deployRes.segments).toHaveLength(1);
    expect(deployRes.intent).toBe("deploy");

    const rollbackRes = service.processVoiceCommand("tenant-a", "actor-1", {
      sessionId: session.id,
      rmsEnergyFrames: [0.02, 0.6, 0.75, 0.05],
      transcript: "rollback last change",
    });
    expect(rollbackRes.intent).toBe("rollback");

    const previewRes = service.processVoiceCommand("tenant-a", "actor-1", {
      sessionId: session.id,
      rmsEnergyFrames: [0.02, 0.55, 0.05],
      transcript: "open preview mode",
    });
    expect(previewRes.intent).toBe("preview");

    const editRes = service.processVoiceCommand("tenant-a", "actor-1", {
      sessionId: session.id,
      rmsEnergyFrames: [0.02, 0.7, 0.65, 0.04],
      transcript: "edit hero section",
    });
    expect(editRes.intent).toBe("edit_section");
    expect(editRes.targetSection).toBe("hero");

    const unknownRes = service.processVoiceCommand("tenant-a", "actor-1", {
      sessionId: session.id,
      rmsEnergyFrames: [0.05, 0.08, 0.03],
      transcript: "what is the weather today",
    });
    expect(unknownRes.speechDetected).toBe(false);
    expect(unknownRes.endpointDetected).toBe(false);
    expect(unknownRes.intent).toBe("unknown");
  });

  it("throws OptimisticLockError (409 conflict) on stale version updates", () => {
    const { session } = service.createSession(
      "tenant-a",
      "actor-1",
      "idem-lock-1",
      {
        language: "es-ES",
        voiceId: "voice-mateo",
        codec: "pcm16",
        sampleRate: 16000,
        vadThreshold: 0.5,
      },
    );

    service.updateSession("tenant-a", "actor-1", session.id, {
      expectedVersion: 1,
      status: "paused",
    });

    try {
      service.updateSession("tenant-a", "actor-1", session.id, {
        expectedVersion: 1,
        language: "fr-FR",
      });
      expect.unreachable("Expected OptimisticLockError");
    } catch (err) {
      expect(err).toBeInstanceOf(OptimisticLockError);
      expect((err as OptimisticLockError).code).toBe("VERSION_CONFLICT");
      expect((err as OptimisticLockError).expectedVersion).toBe(1);
      expect((err as OptimisticLockError).actualVersion).toBe(2);
    }
  });

  it("enforces strict cross-tenant isolation across all operations", () => {
    const { session } = service.createSession(
      "tenant-a",
      "actor-a",
      "idem-iso-1",
      {
        language: "de-DE",
        voiceId: "voice-hans",
        codec: "pcm16",
        sampleRate: 24000,
        vadThreshold: 0.5,
      },
    );
    service.synthesizeTts("tenant-a", "actor-a", {
      sessionId: session.id,
      text: "Hallo Welt.",
      chunkDurationMs: 100,
    });

    expect(service.getSession("tenant-b", session.id)).toBeNull();
    expect(service.listSessions("tenant-b")).toHaveLength(0);
    expect(
      service.updateSession("tenant-b", "actor-b", session.id, {
        expectedVersion: 1,
        status: "closed",
      }),
    ).toBeNull();
    expect(
      service.softDeleteSession("tenant-b", "actor-b", session.id),
    ).toEqual({
      deleted: false,
    });
    expect(service.listChunks("tenant-b", session.id)).toHaveLength(0);
    expect(() => service.streamSse("tenant-b", session.id)).toThrow();
    expect(() =>
      service.synthesizeTts("tenant-b", "actor-b", {
        sessionId: session.id,
        text: "Unauthorized",
        chunkDurationMs: 100,
      }),
    ).toThrow();
  });

  it("formats SSE stream containing CloudEvent envelopes for the session", () => {
    const { session } = service.createSession(
      "tenant-a",
      "actor-1",
      "idem-sse-1",
      {
        language: "ja-JP",
        voiceId: "voice-yuki",
        codec: "pcm16",
        sampleRate: 24000,
        vadThreshold: 0.5,
      },
    );
    service.synthesizeTts("tenant-a", "actor-1", {
      sessionId: session.id,
      text: "こんにちは。テストです。",
      chunkDurationMs: 100,
    });

    const sse = service.streamSse("tenant-a", session.id);
    expect(sse).toContain(`event: ${CLOUD_EVENT_TYPE}`);
    expect(sse).toContain("session.created");
    expect(sse).toContain("tts.synthesized");
    expect(sse).toContain(`"subject":"tenant-a/${session.id}"`);
  });

  it("fails fast with CircuitBreakerOpenError when tenant circuit is open", () => {
    const { session } = service.createSession(
      "tenant-cb",
      "actor-1",
      "idem-cb-1",
      {
        language: "ar-SA",
        voiceId: "voice-layla",
        codec: "pcm16",
        sampleRate: 24000,
        vadThreshold: 0.5,
      },
    );

    circuitBreaker.recordFailure("tenant-cb");
    circuitBreaker.recordFailure("tenant-cb");

    expect(() =>
      service.synthesizeTts("tenant-cb", "actor-1", {
        sessionId: session.id,
        text: "مرحبا",
        chunkDurationMs: 100,
      }),
    ).toThrow(CircuitBreakerOpenError);
  });
});
