import { websiteBuilderOcrExtractionJobsF30 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleOcrPageRepository,
  DrizzleUsageLedgerRepository,
  type FeatureStateRow,
  type OcrPageRow,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  formatSseStream,
  TenantCircuitBreaker,
} from "../../src/server/prod/runtime_primitives";
import {
  type NormalizedOcrBox,
  normalizeOcrPage,
} from "./r34_neural_ocr_r43_attachment_ingestion_adapter";
import {
  type IngestPageInput,
  IngestPageSchema,
  type OcrEngineTier,
  type OcrJobCreateInput,
  type OcrJobCreateParsed,
  OcrJobCreateSchema,
  type OcrJobPatchInput,
  OcrJobPatchSchema,
} from "./r34_neural_ocr_r43_attachment_ingestion_schema";

export const FEATURE_ID_F30 = "R36-F30";
export const CONTRACT_ID_F30 = "OWN-02";
export const CONTRACT_URI_F30 = "contracts.pdf.ops.http.v1";
export const CLOUDEVENT_TYPE_F30 =
  "com.atelier.r36.r34_neural_ocr_r43_attachment_ingestion.v1";
export const CLOUDEVENT_SOURCE_F30 = "/r36/f30/ingest/ocr";
export const MAX_FAST_PATH_MS_PER_PAGE = 180;

type FeatureStateTableArg = ConstructorParameters<
  typeof DrizzleFeatureStateRepository
>[1];

export interface CreateJobResult {
  job: FeatureStateRow;
  deduplicated: boolean;
  event: CloudEventEnvelope<{
    jobId: string;
    fileName: string;
    mimeType: string;
    status: string;
    deduplicated: boolean;
  }>;
}

export interface IngestPageResult {
  page: OcrPageRow;
  event: CloudEventEnvelope<{
    jobId: string;
    pageId: string;
    pageNum: number;
    engineUsed: OcrEngineTier;
    confidenceBps: number;
    pageSha256: string;
    latencyMs: number;
    fastPathSatisfied: boolean;
  }>;
  engineUsed: OcrEngineTier;
  markdownText: string;
  boxes: NormalizedOcrBox[];
  latencyMs: number;
  fastPathSatisfied: boolean;
}

export class R34OcrR43IngestionService {
  private readonly jobRepo: DrizzleFeatureStateRepository;
  private readonly pageRepo: DrizzleOcrPageRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;

  constructor(deps: { db: ProdDb; circuitBreaker?: TenantCircuitBreaker }) {
    this.jobRepo = new DrizzleFeatureStateRepository(
      deps.db,
      websiteBuilderOcrExtractionJobsF30 as unknown as FeatureStateTableArg,
    );
    this.pageRepo = new DrizzleOcrPageRepository(deps.db);
    this.usageRepo = new DrizzleUsageLedgerRepository(deps.db);
    this.circuitBreaker = deps.circuitBreaker ?? new TenantCircuitBreaker();
  }

  private assertCircuitClosed(tenantId: string): void {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error(
        `Circuit breaker is open for tenant ${tenantId} on feature ${FEATURE_ID_F30}.`,
      );
    }
  }

  createJob(
    tenantId: string,
    actorId: string,
    idempotencyKey: string,
    input: OcrJobCreateInput,
  ): CreateJobResult {
    this.assertCircuitClosed(tenantId);
    const startedAt = performance.now();
    try {
      const parsed = OcrJobCreateSchema.parse(input);
      const { row, deduplicated } = this.jobRepo.create({
        tenantId,
        idempotencyKey,
        status: "pending",
        payload: parsed,
      });

      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID_F30,
        operation: "create_job",
        units: deduplicated ? 0 : 1,
        latencyMs,
        statusCode: deduplicated ? 200 : 201,
      });

      const event = buildCloudEvent({
        type: CLOUDEVENT_TYPE_F30,
        source: CLOUDEVENT_SOURCE_F30,
        subject: row.id,
        data: {
          jobId: row.id,
          fileName: parsed.fileName,
          mimeType: parsed.mimeType,
          status: row.status,
          deduplicated,
        },
      });

      this.circuitBreaker.recordSuccess(tenantId);
      return { job: row, deduplicated, event };
    } catch (error) {
      this.circuitBreaker.recordFailure(tenantId);
      throw error;
    }
  }

  getJob(tenantId: string, id: string): FeatureStateRow | null {
    return this.jobRepo.findById(tenantId, id);
  }

  listJobs(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.jobRepo.listByTenant(tenantId, limit);
  }

  updateJob(
    tenantId: string,
    actorId: string,
    id: string,
    input: OcrJobPatchInput,
  ): FeatureStateRow | null {
    const startedAt = performance.now();
    const parsed = OcrJobPatchSchema.parse(input);
    const current = this.jobRepo.findById(tenantId, id);
    if (!current) {
      return null;
    }

    const currentPayload = JSON.parse(
      current.payloadJson,
    ) as OcrJobCreateParsed;
    const nextPayload: OcrJobCreateParsed =
      parsed.minConfidenceBps !== undefined
        ? { ...currentPayload, minConfidenceBps: parsed.minConfidenceBps }
        : currentPayload;

    const updated = this.jobRepo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status,
      payload: nextPayload,
    });

    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID_F30,
      operation: "update_job",
      units: 1,
      latencyMs,
      statusCode: updated ? 200 : 404,
    });

    return updated;
  }

  softDeleteJob(
    tenantId: string,
    actorId: string,
    id: string,
  ): { deleted: boolean } {
    const startedAt = performance.now();
    const deleted = this.jobRepo.softDelete({ tenantId, id });
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID_F30,
      operation: "soft_delete_job",
      units: deleted ? 1 : 0,
      latencyMs,
      statusCode: deleted ? 200 : 404,
    });

    return { deleted };
  }

  ingestPage(
    tenantId: string,
    actorId: string,
    input: IngestPageInput,
  ): IngestPageResult {
    this.assertCircuitClosed(tenantId);
    const startedAt = performance.now();
    try {
      const parsed = IngestPageSchema.parse(input);
      const job = this.jobRepo.findById(tenantId, parsed.jobId);
      if (!job) {
        throw new Error(
          `OCR job ${parsed.jobId} not found for tenant ${tenantId}.`,
        );
      }

      const jobPayload = JSON.parse(job.payloadJson) as OcrJobCreateParsed;
      const normalized = normalizeOcrPage({
        pageNum: parsed.pageNum,
        rawLines: parsed.rawLines,
        tableRows: jobPayload.extractTables ? parsed.tableRows : undefined,
        minConfidenceBps: jobPayload.minConfidenceBps,
      });

      const page = this.pageRepo.savePage({
        tenantId,
        jobId: parsed.jobId,
        pageNum: normalized.pageNum,
        engineUsed: normalized.engineUsed,
        confidenceBps: normalized.confidenceBps,
        markdownText: normalized.markdownText,
        boxes: normalized.boxes,
        pageSha256: normalized.pageSha256,
      });

      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      const fastPathSatisfied = latencyMs < MAX_FAST_PATH_MS_PER_PAGE;

      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID_F30,
        operation: "ingest_page",
        units: 1,
        latencyMs,
        statusCode: 201,
      });

      const event = buildCloudEvent({
        type: CLOUDEVENT_TYPE_F30,
        source: CLOUDEVENT_SOURCE_F30,
        subject: `${parsed.jobId}#page=${parsed.pageNum}`,
        data: {
          jobId: parsed.jobId,
          pageId: page.id,
          pageNum: normalized.pageNum,
          engineUsed: normalized.engineUsed,
          confidenceBps: normalized.confidenceBps,
          pageSha256: normalized.pageSha256,
          latencyMs,
          fastPathSatisfied,
        },
      });

      this.circuitBreaker.recordSuccess(tenantId);
      return {
        page,
        event,
        engineUsed: normalized.engineUsed,
        markdownText: normalized.markdownText,
        boxes: normalized.boxes,
        latencyMs,
        fastPathSatisfied,
      };
    } catch (error) {
      this.circuitBreaker.recordFailure(tenantId);
      throw error;
    }
  }

  listPages(tenantId: string, jobId: string): OcrPageRow[] {
    return this.pageRepo.listByJob(tenantId, jobId);
  }

  streamSse(tenantId: string, id: string): string | null {
    const job = this.jobRepo.findById(tenantId, id);
    if (!job) {
      return null;
    }
    const pages = this.pageRepo.listByJob(tenantId, id);
    const events: Array<{ event: string; id?: string; data: unknown }> = [
      {
        event: "job.snapshot",
        id: job.id,
        data: {
          jobId: job.id,
          status: job.status,
          version: job.version,
          pageCount: pages.length,
        },
      },
      ...pages.map((page) => ({
        event: "page.ingested",
        id: page.id,
        data: {
          pageId: page.id,
          pageNum: page.pageNum,
          engineUsed: page.engineUsed,
          confidenceBps: page.confidenceBps,
          pageSha256: page.pageSha256,
        },
      })),
      {
        event: "done",
        id: job.id,
        data: { jobId: job.id, totalPages: pages.length },
      },
    ];
    return formatSseStream(events);
  }
}
