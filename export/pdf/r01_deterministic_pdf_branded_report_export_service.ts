import { websiteBuilderDocumentExportJobsF24 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzlePdfArtifactRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  type FeatureStateRow,
  type PdfArtifactRow,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  buildCloudEvent,
  formatSseStream,
  TenantCircuitBreaker,
  type CloudEventEnvelope,
} from "../../src/server/prod/runtime_primitives";
import {
  renderDeterministicPdfBytes,
  type RenderedPdfResult,
} from "./r01_deterministic_pdf_branded_report_export_adapter";
import {
  CLOUD_EVENT_TYPE,
  CONTRACT_ID,
  FEATURE_ID,
  PdfExportJobCreateSchema,
  PdfExportJobPatchSchema,
  RenderPdfSchema,
  type PdfExportJobCreateInput,
  type PdfExportJobPatchInput,
  type RenderPdfInput,
} from "./r01_deterministic_pdf_branded_report_export_schema";

type FeatureStateTableArg = ConstructorParameters<
  typeof DrizzleFeatureStateRepository
>[1];

export interface PdfRenderEventData {
  contractId: string;
  jobId: string;
  artifactId: string;
  title: string;
  pageCount: number;
  byteSize: number;
  pdfSha256: string;
  deterministic: boolean;
}

export interface RenderJobResult {
  artifact: PdfArtifactRow;
  rendered: RenderedPdfResult;
  event: CloudEventEnvelope<PdfRenderEventData>;
}

export { OptimisticLockError };

export class R01DeterministicPdfExportService {
  private readonly jobRepo: DrizzleFeatureStateRepository;
  private readonly artifactRepo: DrizzlePdfArtifactRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly eventLog = new Map<
    string,
    CloudEventEnvelope<PdfRenderEventData>[]
  >();

  constructor(params: { db: ProdDb; circuitBreaker?: TenantCircuitBreaker }) {
    this.jobRepo = new DrizzleFeatureStateRepository(
      params.db,
      websiteBuilderDocumentExportJobsF24 as unknown as FeatureStateTableArg,
    );
    this.artifactRepo = new DrizzlePdfArtifactRepository(params.db);
    this.usageRepo = new DrizzleUsageLedgerRepository(params.db);
    this.circuitBreaker = params.circuitBreaker ?? new TenantCircuitBreaker();
  }

  private eventKey(tenantId: string, jobId: string): string {
    return `${tenantId}:${jobId}`;
  }

  createJob(params: {
    tenantId: string;
    actorId?: string;
    idempotencyKey: string;
    input: PdfExportJobCreateInput;
    nowMs?: number;
  }): { row: FeatureStateRow; deduplicated: boolean } {
    const startMs = Date.now();
    const parsed = PdfExportJobCreateSchema.parse(params.input);
    const created = this.jobRepo.create({
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status: "queued",
      payload: parsed,
      nowMs: params.nowMs,
    });

    this.usageRepo.record({
      tenantId: params.tenantId,
      actorId: params.actorId ?? "system",
      featureId: FEATURE_ID,
      operation: "create_job",
      units: created.deduplicated ? 0 : 1,
      latencyMs: Math.max(0, Date.now() - startMs),
      statusCode: created.deduplicated ? 200 : 201,
      nowMs: params.nowMs,
    });

    return created;
  }

  getJob(tenantId: string, id: string): FeatureStateRow | null {
    return this.jobRepo.findById(tenantId, id);
  }

  listJobs(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.jobRepo.listByTenant(tenantId, limit);
  }

  updateJob(params: {
    tenantId: string;
    actorId?: string;
    id: string;
    patch: PdfExportJobPatchInput;
    nowMs?: number;
  }): FeatureStateRow | null {
    const startMs = Date.now();
    const parsed = PdfExportJobPatchSchema.parse(params.patch);
    const existing = this.jobRepo.findById(params.tenantId, params.id);
    if (!existing) {
      return null;
    }

    const currentPayload = JSON.parse(
      existing.payloadJson,
    ) as PdfExportJobCreateInput;
    const nextPayload: PdfExportJobCreateInput = {
      ...currentPayload,
      ...(parsed.title !== undefined ? { title: parsed.title } : {}),
      ...(parsed.watermark !== undefined
        ? { watermark: parsed.watermark }
        : {}),
    };

    const updated = this.jobRepo.updateWithOptimisticLock({
      tenantId: params.tenantId,
      id: params.id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status,
      payload: nextPayload,
      nowMs: params.nowMs,
    });

    this.usageRepo.record({
      tenantId: params.tenantId,
      actorId: params.actorId ?? "system",
      featureId: FEATURE_ID,
      operation: "update_job",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startMs),
      statusCode: 200,
      nowMs: params.nowMs,
    });

    return updated;
  }

  softDeleteJob(params: {
    tenantId: string;
    actorId?: string;
    id: string;
    nowMs?: number;
  }): { deleted: boolean } {
    const startMs = Date.now();
    const deleted = this.jobRepo.softDelete({
      tenantId: params.tenantId,
      id: params.id,
      nowMs: params.nowMs,
    });

    this.usageRepo.record({
      tenantId: params.tenantId,
      actorId: params.actorId ?? "system",
      featureId: FEATURE_ID,
      operation: "soft_delete_job",
      units: deleted ? 1 : 0,
      latencyMs: Math.max(0, Date.now() - startMs),
      statusCode: deleted ? 200 : 404,
      nowMs: params.nowMs,
    });

    return { deleted };
  }

  renderJob(params: {
    tenantId: string;
    actorId?: string;
    input: RenderPdfInput;
    nowMs?: number;
  }): RenderJobResult | null {
    const startMs = Date.now();
    if (this.circuitBreaker.isOpen(params.tenantId)) {
      throw new Error(
        `Circuit breaker open for tenant ${params.tenantId} on ${FEATURE_ID}.`,
      );
    }

    const parsedInput = RenderPdfSchema.parse(params.input);
    const job = this.jobRepo.findById(params.tenantId, parsedInput.jobId);
    if (!job) {
      return null;
    }

    try {
      const payload = JSON.parse(job.payloadJson) as PdfExportJobCreateInput;
      const doc = PdfExportJobCreateSchema.parse(payload);
      const rendered = renderDeterministicPdfBytes(doc);

      const artifact = this.artifactRepo.saveArtifact({
        tenantId: params.tenantId,
        jobId: job.id,
        title: doc.title,
        pageCount: rendered.pageCount,
        byteSize: rendered.byteSize,
        pdfSha256: rendered.pdfSha256,
        deterministic: doc.deterministic,
        nowMs: params.nowMs,
      });

      const event = buildCloudEvent<PdfRenderEventData>({
        type: CLOUD_EVENT_TYPE,
        source: `/${FEATURE_ID}/${params.tenantId}`,
        subject: `pdf_job/${job.id}`,
        data: {
          contractId: CONTRACT_ID,
          jobId: job.id,
          artifactId: artifact.id,
          title: doc.title,
          pageCount: rendered.pageCount,
          byteSize: rendered.byteSize,
          pdfSha256: rendered.pdfSha256,
          deterministic: doc.deterministic,
        },
        nowMs: params.nowMs,
      });

      const key = this.eventKey(params.tenantId, job.id);
      const existingEvents = this.eventLog.get(key) ?? [];
      existingEvents.push(event);
      this.eventLog.set(key, existingEvents);

      this.circuitBreaker.recordSuccess(params.tenantId);

      this.usageRepo.record({
        tenantId: params.tenantId,
        actorId: params.actorId ?? "system",
        featureId: FEATURE_ID,
        operation: "render_pdf",
        units: rendered.pageCount,
        latencyMs: Math.max(0, Date.now() - startMs),
        statusCode: 200,
        nowMs: params.nowMs,
      });

      return { artifact, rendered, event };
    } catch (error) {
      this.circuitBreaker.recordFailure(params.tenantId);
      throw error;
    }
  }

  listArtifacts(
    tenantId: string,
    jobId: string,
    limit = 100,
  ): PdfArtifactRow[] {
    return this.artifactRepo.listByJob(tenantId, jobId, limit);
  }

  streamSse(tenantId: string, id: string): string {
    const job = this.jobRepo.findById(tenantId, id);
    if (!job) {
      return formatSseStream([
        {
          event: "error",
          data: { code: "NOT_FOUND", jobId: id, tenantId },
        },
      ]);
    }

    const artifacts = this.artifactRepo.listByJob(tenantId, id);
    const events = this.eventLog.get(this.eventKey(tenantId, id)) ?? [];

    return formatSseStream([
      {
        event: "job.snapshot",
        id: job.id,
        data: {
          jobId: job.id,
          status: job.status,
          version: job.version,
          artifactCount: artifacts.length,
        },
      },
      ...events.map((ev) => ({
        event: ev.type,
        id: ev.id,
        data: ev,
      })),
    ]);
  }
}
