import { beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  OptimisticLockError,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  normalizeOcrPage,
  routeOcrEngineByConfidence,
} from "./r34_neural_ocr_r43_attachment_ingestion_adapter";
import {
  CLOUDEVENT_TYPE_F30,
  MAX_FAST_PATH_MS_PER_PAGE,
  R34OcrR43IngestionService,
} from "./r34_neural_ocr_r43_attachment_ingestion_service";

describe("R36-F30 R34 Neural OCR & R43 Attachment Ingestion", () => {
  let db: ProdDb;
  let service: R34OcrR43IngestionService;

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new R34OcrR43IngestionService({
      db,
      circuitBreaker: new TenantCircuitBreaker(),
    });
  });

  it("supports job CRUD and idempotent creation", () => {
    const first = service.createJob("tenant-a", "actor-1", "idem-1", {
      fileName: "invoice.pdf",
      mimeType: "application/pdf",
      maxPageCount: 25,
      minConfidenceBps: 8500,
      extractTables: true,
    });
    expect(first.deduplicated).toBe(false);
    expect(first.job.version).toBe(1);
    expect(first.event.type).toBe(CLOUDEVENT_TYPE_F30);

    const replay = service.createJob("tenant-a", "actor-1", "idem-1", {
      fileName: "invoice.pdf",
      mimeType: "application/pdf",
    });
    expect(replay.deduplicated).toBe(true);
    expect(replay.job.id).toBe(first.job.id);

    const fetched = service.getJob("tenant-a", first.job.id);
    expect(fetched?.id).toBe(first.job.id);

    const listed = service.listJobs("tenant-a");
    expect(listed).toHaveLength(1);

    const updated = service.updateJob("tenant-a", "actor-1", first.job.id, {
      expectedVersion: 1,
      status: "processing",
      minConfidenceBps: 9000,
    });
    expect(updated?.status).toBe("processing");
    expect(updated?.version).toBe(2);

    const deleted = service.softDeleteJob("tenant-a", "actor-1", first.job.id);
    expect(deleted).toEqual({ deleted: true });
    expect(service.getJob("tenant-a", first.job.id)).toBeNull();
  });

  it("routes OCR engine tiers by confidence threshold", () => {
    expect(routeOcrEngineByConfidence(9200, 8500)).toBe("tesseract-fast");
    expect(routeOcrEngineByConfidence(8500, 8500)).toBe("tesseract-fast");
    expect(routeOcrEngineByConfidence(7500, 8500)).toBe("surya-layout");
    expect(routeOcrEngineByConfidence(6000, 8500)).toBe("paddle-ocr");
    expect(routeOcrEngineByConfidence(4200, 8500)).toBe("minicpm-v-fallback");
  });

  it("normalizes bounding boxes to [0..1000], formats Markdown tables, and hashes deterministically", () => {
    const input = {
      pageNum: 1,
      minConfidenceBps: 8500,
      rawLines: [
        {
          text: "Quarterly Summary",
          x: 200,
          y: 100,
          width: 1800,
          height: 150,
          confidenceBps: 9400,
        },
        {
          text: "Revenue",
          x: 200,
          y: 400,
          width: 600,
          height: 100,
          confidenceBps: 9000,
        },
      ],
      tableRows: [
        ["Quarter", "Amount"],
        ["Q1", "$120k"],
        ["Q2", "$145k"],
      ],
    };

    const first = normalizeOcrPage(input);
    const second = normalizeOcrPage(input);

    expect(first.engineUsed).toBe("tesseract-fast");
    expect(first.confidenceBps).toBe(9200);
    expect(first.pageSha256).toBe(second.pageSha256);

    for (const box of first.boxes) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x).toBeLessThanOrEqual(1000);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeLessThanOrEqual(1000);
      expect(box.x + box.width).toBeLessThanOrEqual(1000);
      expect(box.y + box.height).toBeLessThanOrEqual(1000);
    }

    expect(first.markdownText).toContain("Quarterly Summary");
    expect(first.markdownText).toContain("| Quarter | Amount |");
    expect(first.markdownText).toContain("| --- | --- |");
    expect(first.markdownText).toContain("| Q1 | $120k |");
  });

  it("ingests pages within the <180ms/page fast-path and emits CloudEvents", () => {
    const { job } = service.createJob("tenant-a", "actor-1", "idem-fast", {
      fileName: "scan.png",
      mimeType: "image/png",
      minConfidenceBps: 8500,
    });

    const result = service.ingestPage("tenant-a", "actor-1", {
      jobId: job.id,
      pageNum: 1,
      rawLines: [
        {
          text: "Low clarity scan",
          x: 50,
          y: 50,
          width: 400,
          height: 40,
          confidenceBps: 4800,
        },
      ],
      tableRows: [
        ["Item", "Qty"],
        ["Widget", "3"],
      ],
    });

    expect(result.engineUsed).toBe("minicpm-v-fallback");
    expect(result.latencyMs).toBeLessThan(MAX_FAST_PATH_MS_PER_PAGE);
    expect(result.fastPathSatisfied).toBe(true);
    expect(result.event.type).toBe(CLOUDEVENT_TYPE_F30);
    expect(result.event.data.pageSha256).toBe(result.page.pageSha256);

    const pages = service.listPages("tenant-a", job.id);
    expect(pages).toHaveLength(1);
    expect(pages[0]?.engineUsed).toBe("minicpm-v-fallback");
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const { job } = service.createJob("tenant-a", "actor-1", "idem-lock", {
      fileName: "contract.pdf",
      mimeType: "application/pdf",
    });

    service.updateJob("tenant-a", "actor-1", job.id, {
      expectedVersion: 1,
      status: "processing",
    });

    expect(() =>
      service.updateJob("tenant-a", "actor-1", job.id, {
        expectedVersion: 1,
        status: "completed",
      }),
    ).toThrow(OptimisticLockError);
  });

  it("enforces strict cross-tenant isolation across jobs, pages, and SSE", () => {
    const { job } = service.createJob("tenant-a", "actor-a", "idem-iso", {
      fileName: "secret.pdf",
      mimeType: "application/pdf",
    });

    service.ingestPage("tenant-a", "actor-a", {
      jobId: job.id,
      pageNum: 1,
      rawLines: [
        {
          text: "Confidential",
          x: 10,
          y: 10,
          width: 200,
          height: 20,
          confidenceBps: 9100,
        },
      ],
    });

    expect(service.getJob("tenant-b", job.id)).toBeNull();
    expect(service.listJobs("tenant-b")).toHaveLength(0);
    expect(
      service.updateJob("tenant-b", "actor-b", job.id, {
        expectedVersion: 1,
        status: "failed",
      }),
    ).toBeNull();
    expect(service.softDeleteJob("tenant-b", "actor-b", job.id)).toEqual({
      deleted: false,
    });
    expect(service.listPages("tenant-b", job.id)).toHaveLength(0);
    expect(service.streamSse("tenant-b", job.id)).toBeNull();
    expect(() =>
      service.ingestPage("tenant-b", "actor-b", {
        jobId: job.id,
        pageNum: 2,
        rawLines: [
          {
            text: "Injected",
            x: 0,
            y: 0,
            width: 100,
            height: 20,
            confidenceBps: 9000,
          },
        ],
      }),
    ).toThrow();
  });

  it("formats SSE stream with snapshot, page events, and done marker", () => {
    const { job } = service.createJob("tenant-a", "actor-1", "idem-sse", {
      fileName: "report.pdf",
      mimeType: "application/pdf",
    });

    service.ingestPage("tenant-a", "actor-1", {
      jobId: job.id,
      pageNum: 1,
      rawLines: [
        {
          text: "Page one",
          x: 10,
          y: 20,
          width: 300,
          height: 30,
          confidenceBps: 7600,
        },
      ],
    });

    const sse = service.streamSse("tenant-a", job.id);
    expect(sse).not.toBeNull();
    expect(sse).toContain("event: job.snapshot");
    expect(sse).toContain("event: page.ingested");
    expect(sse).toContain('"engineUsed":"surya-layout"');
    expect(sse).toContain("event: done");
  });
});
