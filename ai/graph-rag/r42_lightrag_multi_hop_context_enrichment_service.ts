import { websiteBuilderGraphSyncEntitiesF28 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleGraphEdgeRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  type FeatureStateRow,
  type GraphEdgeRow,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  formatSseStream,
  sha256Checksum,
  TenantCircuitBreaker,
  type CloudEventEnvelope,
} from "../../src/server/prod/runtime_primitives";
import {
  traverseMultiHopGraph,
  type MultiHopTraversalResult,
} from "./r42_lightrag_multi_hop_context_enrichment_adapter";
import {
  GraphIndexCreateSchema,
  GraphIndexPatchSchema,
  IngestTripleSchema,
  MultiHopQuerySchema,
  R36_F28_CLOUDEVENT_SOURCE,
  R36_F28_CLOUDEVENT_TYPE,
  R36_F28_CONTRACT_ID,
  R36_F28_CONTRACT_VERSION,
  R36_F28_FEATURE_ID,
  type GraphIndexCreateInput,
  type GraphIndexPatchInput,
  type GraphIndexPayload,
  type IngestTripleInput,
  type MultiHopQueryInput,
} from "./r42_lightrag_multi_hop_context_enrichment_schema";

type FeatureStateTableArg = ConstructorParameters<
  typeof DrizzleFeatureStateRepository
>[1];

export interface GraphIndexView {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  status: string;
  version: number;
  auditChecksum: string;
  deletedAt: number | null;
  createdAt: number;
  updatedAt: number;
  payload: GraphIndexPayload;
}

export interface IngestTriplesResult {
  ingestedCount: number;
  edges: GraphEdgeRow[];
  event: CloudEventEnvelope<{
    indexId: string | null;
    edgeCount: number;
    edgeDigestSha256: string;
  }>;
}

export interface MultiHopQueryResult extends MultiHopTraversalResult {
  latencyMs: number;
  withinSlo200Ms: boolean;
  contractId: string;
  contractVersion: string;
}

export interface R42LightRagGraphServiceOptions {
  db: ProdDb;
  circuitBreaker?: TenantCircuitBreaker;
}

export class R42LightRagGraphService {
  private readonly stateRepo: DrizzleFeatureStateRepository;
  private readonly edgeRepo: DrizzleGraphEdgeRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly emittedEvents: CloudEventEnvelope[] = [];

  constructor(options: R42LightRagGraphServiceOptions) {
    this.stateRepo = new DrizzleFeatureStateRepository(
      options.db,
      websiteBuilderGraphSyncEntitiesF28 as unknown as FeatureStateTableArg,
    );
    this.edgeRepo = new DrizzleGraphEdgeRepository(options.db);
    this.usageRepo = new DrizzleUsageLedgerRepository(options.db);
    this.circuitBreaker = options.circuitBreaker ?? new TenantCircuitBreaker();
  }

  private assertCircuitClosed(tenantId: string): void {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error(
        `Circuit breaker is open for tenant ${tenantId} on feature ${R36_F28_FEATURE_ID}.`,
      );
    }
  }

  private emitEvent<T>(subject: string, data: T): CloudEventEnvelope<T> {
    const event = buildCloudEvent({
      type: R36_F28_CLOUDEVENT_TYPE,
      source: R36_F28_CLOUDEVENT_SOURCE,
      subject,
      data,
    });
    this.emittedEvents.push(event);
    return event;
  }

  private toIndexView(row: FeatureStateRow): GraphIndexView {
    const parsed = JSON.parse(row.payloadJson) as GraphIndexPayload;
    return {
      id: row.id,
      tenantId: row.tenantId,
      idempotencyKey: row.idempotencyKey,
      status: row.status,
      version: row.version,
      auditChecksum: row.auditChecksum,
      deletedAt: row.deletedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      payload: parsed,
    };
  }

  createIndex(params: {
    tenantId: string;
    actorId?: string;
    idempotencyKey: string;
    input: GraphIndexCreateInput;
  }): { index: GraphIndexView; deduplicated: boolean } {
    this.assertCircuitClosed(params.tenantId);
    const startedAt = performance.now();
    try {
      const parsed = GraphIndexCreateSchema.parse(params.input);
      const { row, deduplicated } = this.stateRepo.create({
        tenantId: params.tenantId,
        idempotencyKey: params.idempotencyKey,
        status: "active",
        payload: parsed,
      });

      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      this.usageRepo.record({
        tenantId: params.tenantId,
        actorId: params.actorId ?? "system",
        featureId: R36_F28_FEATURE_ID,
        operation: "create_index",
        units: deduplicated ? 0 : 1,
        latencyMs,
        statusCode: deduplicated ? 200 : 201,
      });

      if (!deduplicated) {
        this.emitEvent(`index/${row.id}`, {
          action: "index_created",
          indexId: row.id,
          indexName: parsed.indexName,
          domainNamespace: parsed.domainNamespace,
        });
      }

      this.circuitBreaker.recordSuccess(params.tenantId);
      return { index: this.toIndexView(row), deduplicated };
    } catch (error) {
      this.circuitBreaker.recordFailure(params.tenantId);
      throw error;
    }
  }

  getIndex(tenantId: string, id: string): GraphIndexView | null {
    const row = this.stateRepo.findById(tenantId, id);
    return row ? this.toIndexView(row) : null;
  }

  listIndexes(tenantId: string, limit = 50): GraphIndexView[] {
    return this.stateRepo
      .listByTenant(tenantId, limit)
      .map((row) => this.toIndexView(row));
  }

  updateIndex(params: {
    tenantId: string;
    actorId?: string;
    id: string;
    input: GraphIndexPatchInput;
  }): GraphIndexView | null {
    this.assertCircuitClosed(params.tenantId);
    const startedAt = performance.now();
    const parsed = GraphIndexPatchSchema.parse(params.input);
    const current = this.stateRepo.findById(params.tenantId, params.id);
    if (!current) {
      return null;
    }
    if (current.version !== parsed.expectedVersion) {
      throw new OptimisticLockError(parsed.expectedVersion, current.version);
    }

    const currentPayload = JSON.parse(current.payloadJson) as GraphIndexPayload;
    const nextPayload: GraphIndexPayload = {
      indexName: currentPayload.indexName,
      domainNamespace: currentPayload.domainNamespace,
      maxHops: parsed.maxHops ?? currentPayload.maxHops,
      decayFactor: parsed.decayFactor ?? currentPayload.decayFactor,
    };

    const updated = this.stateRepo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status,
      payload: nextPayload,
    });
    if (!updated) {
      return null;
    }

    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    this.usageRepo.record({
      tenantId: params.tenantId,
      actorId: params.actorId ?? "system",
      featureId: R36_F28_FEATURE_ID,
      operation: "update_index",
      units: 1,
      latencyMs,
      statusCode: 200,
    });
    this.emitEvent(`index/${updated.id}`, {
      action: "index_updated",
      indexId: updated.id,
      version: updated.version,
      status: updated.status,
    });
    this.circuitBreaker.recordSuccess(params.tenantId);
    return this.toIndexView(updated);
  }

  softDeleteIndex(params: { tenantId: string; actorId?: string; id: string }): {
    deleted: boolean;
  } {
    this.assertCircuitClosed(params.tenantId);
    const startedAt = performance.now();
    const deleted = this.stateRepo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
    });
    if (deleted) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      this.usageRepo.record({
        tenantId: params.tenantId,
        actorId: params.actorId ?? "system",
        featureId: R36_F28_FEATURE_ID,
        operation: "soft_delete_index",
        units: 1,
        latencyMs,
        statusCode: 200,
      });
      this.emitEvent(`index/${params.id}`, {
        action: "index_deleted",
        indexId: params.id,
      });
    }
    this.circuitBreaker.recordSuccess(params.tenantId);
    return { deleted };
  }

  ingestTriples(params: {
    tenantId: string;
    actorId?: string;
    indexId?: string;
    input: IngestTripleInput;
  }): IngestTriplesResult {
    this.assertCircuitClosed(params.tenantId);
    const startedAt = performance.now();
    try {
      const parsed = IngestTripleSchema.parse(params.input);
      const inserted: GraphEdgeRow[] = [];

      for (const edge of parsed.edges) {
        const row = this.edgeRepo.addEdge({
          tenantId: params.tenantId,
          sourceEntity: edge.sourceEntity,
          relation: edge.relation,
          targetEntity: edge.targetEntity,
          weight: edge.weight,
          metadata: edge.metadata,
        });
        inserted.push(row);
      }

      const edgeDigestSha256 = sha256Checksum(
        inserted.map((edge) => ({
          id: edge.id,
          sourceEntity: edge.sourceEntity,
          relation: edge.relation,
          targetEntity: edge.targetEntity,
          weight: edge.weight,
        })),
      );

      const event = this.emitEvent(
        params.indexId ? `index/${params.indexId}/edges` : "edges",
        {
          indexId: params.indexId ?? null,
          edgeCount: inserted.length,
          edgeDigestSha256,
        },
      );

      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      this.usageRepo.record({
        tenantId: params.tenantId,
        actorId: params.actorId ?? "system",
        featureId: R36_F28_FEATURE_ID,
        operation: "ingest_triples",
        units: inserted.length,
        latencyMs,
        statusCode: 201,
      });

      this.circuitBreaker.recordSuccess(params.tenantId);
      return {
        ingestedCount: inserted.length,
        edges: inserted,
        event,
      };
    } catch (error) {
      this.circuitBreaker.recordFailure(params.tenantId);
      throw error;
    }
  }

  queryMultiHop(params: {
    tenantId: string;
    actorId?: string;
    indexId?: string;
    input: MultiHopQueryInput;
  }): MultiHopQueryResult {
    this.assertCircuitClosed(params.tenantId);
    const startedAt = performance.now();
    try {
      const parsed = MultiHopQuerySchema.parse(params.input);
      const index = params.indexId
        ? this.getIndex(params.tenantId, params.indexId)
        : null;
      const decayFactor = index?.payload.decayFactor ?? 0.7;

      const edges = this.edgeRepo.listByTenant(params.tenantId);
      const traversal = traverseMultiHopGraph(edges, {
        seedEntities: parsed.seedEntities,
        maxHops: parsed.maxHops,
        decayFactor,
        topK: parsed.topK,
      });

      const latencyMs = Math.max(0, performance.now() - startedAt);
      const withinSlo200Ms = latencyMs < 200;

      this.usageRepo.record({
        tenantId: params.tenantId,
        actorId: params.actorId ?? "system",
        featureId: R36_F28_FEATURE_ID,
        operation: "query_multi_hop",
        units: traversal.rankedEntities.length,
        latencyMs: Math.round(latencyMs),
        statusCode: 200,
      });

      this.circuitBreaker.recordSuccess(params.tenantId);
      return {
        ...traversal,
        latencyMs,
        withinSlo200Ms,
        contractId: R36_F28_CONTRACT_ID,
        contractVersion: R36_F28_CONTRACT_VERSION,
      };
    } catch (error) {
      this.circuitBreaker.recordFailure(params.tenantId);
      throw error;
    }
  }

  listEdges(tenantId: string, limit = 1000): GraphEdgeRow[] {
    return this.edgeRepo.listByTenant(tenantId, limit);
  }

  listEmittedEvents(): readonly CloudEventEnvelope[] {
    return this.emittedEvents;
  }

  streamSse(tenantId: string, id: string): string {
    const index = this.getIndex(tenantId, id);
    if (!index) {
      return formatSseStream([
        {
          id: `${id}:missing`,
          event: "error",
          data: {
            code: "NOT_FOUND",
            featureId: R36_F28_FEATURE_ID,
            indexId: id,
          },
        },
      ]);
    }

    const edgeCount = this.edgeRepo.listByTenant(tenantId).length;
    const digest = sha256Checksum({
      id: index.id,
      version: index.version,
      auditChecksum: index.auditChecksum,
      edgeCount,
    });

    return formatSseStream([
      {
        id: `${index.id}:v${index.version}`,
        event: "graph.index.snapshot",
        data: {
          contractId: R36_F28_CONTRACT_ID,
          contractVersion: R36_F28_CONTRACT_VERSION,
          indexId: index.id,
          status: index.status,
          version: index.version,
          indexName: index.payload.indexName,
          domainNamespace: index.payload.domainNamespace,
        },
      },
      {
        id: `${index.id}:edges`,
        event: "graph.edges.summary",
        data: {
          edgeCount,
          digestSha256: digest,
          eventType: R36_F28_CLOUDEVENT_TYPE,
        },
      },
      {
        id: `${index.id}:done`,
        event: "done",
        data: { ok: true, indexId: index.id },
      },
    ]);
  }
}
