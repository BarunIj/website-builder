import {
  SearchOwnershipError,
  type DrizzleFeatureStateRepository,
  type DrizzleSearchDocumentRepository,
  type DrizzleUsageLedgerRepository,
  type FeatureStateRow,
  type SearchDocumentRow,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  sha256Checksum,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  computeDeterministicEmbedding,
  computeHybridRrfRanking,
  type HybridIndexDocument,
  tokenizeText,
} from "./r24_hybrid_lexical_vector_search_adapter_adapter";
import {
  HYBRID_SEARCH_CONTRACT,
  type HybridSearchCreateInput,
  HybridSearchCreateSchema,
  type HybridSearchHit,
  type HybridSearchPatchInput,
  HybridSearchPatchSchema,
  type HybridSearchQueryInput,
  HybridSearchQuerySchema,
  type HybridSearchResponse,
  type HybridSearchStatus,
} from "./r24_hybrid_lexical_vector_search_adapter_schema";

export { HYBRID_SEARCH_CONTRACT };

export const F14_EVENT_TYPE =
  "com.atelier.r36.r24_hybrid_lexical_vector_search_adapter.v1";

const F14_FEATURE_ID = "R36-F14";
const F14_EVENT_SOURCE = "/search/meili/r24-hybrid-lexical-vector-search";

export interface HybridSearchServiceOptions {
  searchDocs?: DrizzleSearchDocumentRepository;
  breaker?: TenantCircuitBreaker;
}

interface PersistedSearchCheckpointPayload {
  contract: typeof HYBRID_SEARCH_CONTRACT;
  owner: string;
  indexName: string;
  status: HybridSearchStatus;
  indexedCount: number;
  totalIndexed: number;
  query: string | null;
  topK: number;
  rrfK: number;
  hits: HybridSearchHit[];
  degraded: boolean;
  fallbackCode: "SES-2" | null;
  fallbackReason: string | null;
  latencyMs: number;
  checkpointChecksum: string;
}

function parseCheckpointPayload(
  payloadJson: string,
): Partial<PersistedSearchCheckpointPayload> {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed as Partial<PersistedSearchCheckpointPayload>;
    }
    return {};
  } catch {
    return {};
  }
}

function safeParseStringArray(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string");
    }
    return [];
  } catch {
    return [];
  }
}

function safeParseNumberArray(json: string): number[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (item): item is number =>
          typeof item === "number" && Number.isFinite(item),
      );
    }
    return [];
  } catch {
    return [];
  }
}

function safeParseRecord(json: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function rowToIndexDocument(row: SearchDocumentRow): HybridIndexDocument {
  return {
    docId: row.docId,
    title: row.title,
    content: row.content,
    tokens: safeParseStringArray(row.tokensJson),
    embedding: safeParseNumberArray(row.embeddingJson),
    metadata: safeParseRecord(row.metadataJson),
  };
}

export class R24HybridLexicalVectorSearchService {
  private readonly searchDocs?: DrizzleSearchDocumentRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    private readonly repo: DrizzleFeatureStateRepository,
    private readonly usageLedger: DrizzleUsageLedgerRepository,
    options: HybridSearchServiceOptions = {},
  ) {
    this.searchDocs = options.searchDocs;
    this.breaker = options.breaker ?? new TenantCircuitBreaker();
  }

  create(params: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    input: HybridSearchCreateInput;
  }): {
    row: FeatureStateRow;
    deduplicated: boolean;
    event: CloudEventEnvelope;
    degraded: boolean;
    latencyMs: number;
    indexedCount: number;
    totalIndexed: number;
    hits: HybridSearchHit[];
    contract: typeof HYBRID_SEARCH_CONTRACT;
  } {
    const startedAt = performance.now();
    const parsed = HybridSearchCreateSchema.parse(params.input);

    const existing = this.repo.findByIdempotencyKey(
      params.tenantId,
      params.idempotencyKey,
    );
    if (existing) {
      const latencyMs = Number(
        Math.max(0, performance.now() - startedAt).toFixed(3),
      );
      const existingPayload = parseCheckpointPayload(existing.payloadJson);
      const degraded = existing.status === "degraded_fallback";
      const hits = existingPayload.hits ?? [];
      const totalIndexed = existingPayload.totalIndexed ?? 0;
      const indexedCount = existingPayload.indexedCount ?? 0;
      const event = buildCloudEvent({
        type: F14_EVENT_TYPE,
        source: F14_EVENT_SOURCE,
        subject: existing.id,
        data: {
          tenantId: params.tenantId,
          actorId: params.actorId,
          rowId: existing.id,
          status: existing.status,
          degraded,
          deduplicated: true,
          indexedCount,
          totalIndexed,
          auditChecksum: existing.auditChecksum,
        },
      });
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F14_FEATURE_ID,
        operation: "create_deduplicated",
        units: 1,
        latencyMs: Math.round(latencyMs),
        statusCode: 200,
      });
      return {
        row: existing,
        deduplicated: true,
        event,
        degraded,
        latencyMs,
        indexedCount,
        totalIndexed,
        hits,
        contract: HYBRID_SEARCH_CONTRACT,
      };
    }

    let status: HybridSearchStatus = "indexed";
    let degraded = false;
    let fallbackCode: "SES-2" | null = null;
    let fallbackReason: string | null = null;
    let indexedCount = 0;
    let totalIndexed = 0;
    let hits: HybridSearchHit[] = [];

    if (parsed.simulateDegraded) {
      degraded = true;
      status = "degraded_fallback";
      fallbackCode = "SES-2";
      fallbackReason = "SIMULATED_DEGRADED_SEARCH";
    } else if (this.breaker.isOpen(params.tenantId)) {
      degraded = true;
      status = "degraded_fallback";
      fallbackCode = "SES-2";
      fallbackReason = "CIRCUIT_BREAKER_OPEN";
    } else {
      try {
        const preparedDocs: HybridIndexDocument[] = [];
        for (const doc of parsed.documents) {
          const tokens = tokenizeText(`${doc.title} ${doc.content}`);
          const embedding =
            doc.embedding && doc.embedding.length > 0
              ? doc.embedding
              : computeDeterministicEmbedding(`${doc.title} ${doc.content}`);
          const metadata = doc.metadata ?? {};
          if (this.searchDocs) {
            this.searchDocs.upsertDocument({
              tenantId: params.tenantId,
              access: {
                owner: params.actorId,
                readers: doc.readers ?? [],
                batch: sha256Checksum(params.idempotencyKey),
              },
              docId: doc.docId,
              title: doc.title,
              content: doc.content,
              tokens,
              embedding,
              metadata,
            });
          }
          preparedDocs.push({
            docId: doc.docId,
            title: doc.title,
            content: doc.content,
            tokens,
            embedding,
            metadata,
          });
          indexedCount += 1;
        }

        const tenantDocs = this.searchDocs
          ? this.searchDocs
              .listVisible(params.tenantId, params.actorId)
              .map(rowToIndexDocument)
          : preparedDocs;
        totalIndexed = tenantDocs.length;

        if (parsed.query) {
          hits = computeHybridRrfRanking({
            documents: tenantDocs,
            query: parsed.query,
            queryEmbedding: parsed.queryEmbedding,
            topK: parsed.topK,
            rrfK: parsed.rrfK,
          });
        }
        this.breaker.recordSuccess(params.tenantId);
      } catch (err: unknown) {
        if (err instanceof SearchOwnershipError) throw err;
        this.breaker.recordFailure(params.tenantId);
        degraded = true;
        status = "degraded_fallback";
        fallbackCode = "SES-2";
        fallbackReason =
          err instanceof Error && err.message.length > 0
            ? err.message
            : "OWN07_HYBRID_SEARCH_UNAVAILABLE";
      }
    }

    const latencyMs = Number(
      Math.max(0, performance.now() - startedAt).toFixed(3),
    );

    const checkpointChecksum = sha256Checksum({
      tenantId: params.tenantId,
      indexName: parsed.indexName,
      status,
      indexedCount,
      totalIndexed,
      query: parsed.query ?? null,
      hitIds: hits.map((h) => h.docId),
      degraded,
      fallbackCode,
    });

    const payload: PersistedSearchCheckpointPayload = {
      owner: params.actorId,
      contract: HYBRID_SEARCH_CONTRACT,
      indexName: parsed.indexName,
      status,
      indexedCount,
      totalIndexed,
      query: parsed.query ?? null,
      topK: parsed.topK,
      rrfK: parsed.rrfK,
      hits,
      degraded,
      fallbackCode,
      fallbackReason,
      latencyMs,
      checkpointChecksum,
    };

    const { row, deduplicated } = this.repo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status,
      payload,
    });

    const event = buildCloudEvent({
      type: F14_EVENT_TYPE,
      source: F14_EVENT_SOURCE,
      subject: row.id,
      data: {
        tenantId: params.tenantId,
        actorId: params.actorId,
        rowId: row.id,
        indexName: parsed.indexName,
        status: row.status,
        degraded,
        deduplicated,
        indexedCount,
        totalIndexed,
        hitsCount: hits.length,
        auditChecksum: row.auditChecksum,
      },
    });

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F14_FEATURE_ID,
      operation: degraded ? "create_degraded_fallback" : "create",
      units: Math.max(1, indexedCount),
      latencyMs: Math.round(latencyMs),
      statusCode: deduplicated ? 200 : degraded ? 503 : 201,
    });

    return {
      row,
      deduplicated,
      event,
      degraded,
      latencyMs,
      indexedCount,
      totalIndexed,
      hits,
      contract: HYBRID_SEARCH_CONTRACT,
    };
  }

  /**
   * Executes BM25 + 8-bit quantized ANN + RRF hybrid search strictly over
   * tenantId's persisted SQLite documents in DrizzleSearchDocumentRepository.
   */
  search(params: {
    tenantId: string;
    actorId: string;
    input: HybridSearchQueryInput;
  }): HybridSearchResponse {
    const startedAt = performance.now();
    const parsed = HybridSearchQuerySchema.parse(params.input);

    const rows = this.searchDocs
      ? this.searchDocs.listVisible(params.tenantId, params.actorId)
      : [];
    const documents = rows.map(rowToIndexDocument);

    const hits = computeHybridRrfRanking({
      documents,
      query: parsed.query,
      queryEmbedding: parsed.queryEmbedding,
      topK: parsed.topK,
      rrfK: parsed.rrfK,
    });

    const latencyMs = Number(
      Math.max(0, performance.now() - startedAt).toFixed(3),
    );

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F14_FEATURE_ID,
      operation: "search",
      units: 1,
      latencyMs: Math.round(latencyMs),
      statusCode: 200,
    });

    return {
      hits,
      totalIndexed: rows.length,
      latencyMs,
      contract: HYBRID_SEARCH_CONTRACT,
    };
  }

  listDocuments(tenantId: string): SearchDocumentRow[] {
    if (!this.searchDocs) return [];
    return this.searchDocs.listByTenant(tenantId);
  }

  list(tenantId: string): FeatureStateRow[] {
    const startedAt = performance.now();
    const rows = this.repo.listByTenant(tenantId);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: F14_FEATURE_ID,
      operation: "list",
      units: Math.max(1, rows.length),
      latencyMs: Math.round(Math.max(0, performance.now() - startedAt)),
      statusCode: 200,
    });
    return rows;
  }

  getById(tenantId: string, id: string): FeatureStateRow | null {
    const startedAt = performance.now();
    const row = this.repo.findById(tenantId, id);
    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: F14_FEATURE_ID,
      operation: "getById",
      units: 1,
      latencyMs: Math.round(Math.max(0, performance.now() - startedAt)),
      statusCode: row ? 200 : 404,
    });
    return row;
  }

  findOwnerTenantById(id: string): string | null {
    return this.repo.findOwnerTenantById(id);
  }

  update(params: {
    tenantId: string;
    actorId: string;
    id: string;
    input: HybridSearchPatchInput;
  }): FeatureStateRow | null {
    const startedAt = performance.now();
    const parsedPatch = HybridSearchPatchSchema.parse(params.input);
    const existing = this.repo.findById(params.tenantId, params.id);
    if (!existing) {
      this.usageLedger.record({
        tenantId: params.tenantId,
        actorId: params.actorId,
        featureId: F14_FEATURE_ID,
        operation: "update",
        units: 1,
        latencyMs: Math.round(Math.max(0, performance.now() - startedAt)),
        statusCode: 404,
      });
      return null;
    }

    const currentPayload = parseCheckpointPayload(existing.payloadJson);
    const nextStatus =
      parsedPatch.status ?? (existing.status as HybridSearchStatus);
    const nextPayload: Record<string, unknown> = {
      ...currentPayload,
      status: nextStatus,
      degraded: nextStatus === "degraded_fallback",
      patchChecksum: sha256Checksum({
        id: params.id,
        expectedVersion: parsedPatch.expectedVersion,
        status: nextStatus,
      }),
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: parsedPatch.expectedVersion,
      status: nextStatus,
      payload: nextPayload,
    });

    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F14_FEATURE_ID,
      operation: "update",
      units: 1,
      latencyMs: Math.round(Math.max(0, performance.now() - startedAt)),
      statusCode: updated ? 200 : 404,
    });

    return updated;
  }

  softDelete(params: {
    tenantId: string;
    actorId: string;
    id: string;
  }): boolean {
    const startedAt = performance.now();
    const deleted = this.repo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    this.usageLedger.record({
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: F14_FEATURE_ID,
      operation: "softDelete",
      units: 1,
      latencyMs: Math.round(Math.max(0, performance.now() - startedAt)),
      statusCode: deleted ? 200 : 404,
    });
    return deleted;
  }

  streamSse(tenantId: string, id: string): string | null {
    const startedAt = performance.now();
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      this.usageLedger.record({
        tenantId,
        actorId: "system",
        featureId: F14_FEATURE_ID,
        operation: "streamSse",
        units: 1,
        latencyMs: Math.round(Math.max(0, performance.now() - startedAt)),
        statusCode: 404,
      });
      return null;
    }

    const payload = parseCheckpointPayload(row.payloadJson);
    const stream = formatSseStream([
      {
        id: `${row.id}:1`,
        event: "search.checkpoint",
        data: {
          rowId: row.id,
          indexName: payload.indexName ?? null,
          status: row.status,
          indexedCount: payload.indexedCount ?? 0,
          totalIndexed: payload.totalIndexed ?? 0,
          degraded: row.status === "degraded_fallback",
        },
      },
      {
        id: `${row.id}:2`,
        event: "search.hits",
        data: {
          rowId: row.id,
          contract: HYBRID_SEARCH_CONTRACT,
          query: payload.query ?? null,
          hits: payload.hits ?? [],
          auditChecksum: row.auditChecksum,
        },
      },
      {
        id: `${row.id}:3`,
        event: "done",
        data: {
          rowId: row.id,
          version: row.version,
          status: row.status,
        },
      },
    ]);

    this.usageLedger.record({
      tenantId,
      actorId: "system",
      featureId: F14_FEATURE_ID,
      operation: "streamSse",
      units: 1,
      latencyMs: Math.round(Math.max(0, performance.now() - startedAt)),
      statusCode: 200,
    });

    return stream;
  }
}
