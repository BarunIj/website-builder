import crypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  escapeHtml,
  renderDeterministicPdfBytes,
} from "./r01_deterministic_pdf_branded_report_export_adapter";
import {
  CLOUD_EVENT_TYPE,
  CONTRACT_ID,
} from "./r01_deterministic_pdf_branded_report_export_schema";
import {
  OptimisticLockError,
  R01DeterministicPdfExportService,
} from "./r01_deterministic_pdf_branded_report_export_service";

describe("R36-F24 R01 Deterministic PDF & Branded Report Export", () => {
  let db: ProdDb;
  let service: R01DeterministicPdfExportService;

  const baseDoc = {
    title: "Q4 Atelier Executive Summary",
    brandName: "Atelier Studio",
    primaryColorHex: "#1d4ed8",
    watermark: "CONFIDENTIAL",
    deterministic: true,
    sections: [
      {
        heading: "Revenue Overview",
        body: "Recurring subscriptions grew 24% quarter-over-quarter with strong net retention.",
      },
      {
        heading: "Operational Milestones",
        body: "Deterministic PDF pipeline achieved byte-identical artifact verification across all regions.",
      },
    ],
  };

  beforeEach(() => {
    db = createProdSqliteDb(":memory:");
    service = new R01DeterministicPdfExportService({ db });
  });

  it("supports job CRUD lifecycle and soft delete", () => {
    const created = service.createJob({
      tenantId: "tenant_a",
      actorId: "user_1",
      idempotencyKey: "idem-crud-1",
      input: baseDoc,
      nowMs: 1_700_000_000_000,
    });

    expect(created.deduplicated).toBe(false);
    expect(created.row.status).toBe("queued");
    expect(created.row.version).toBe(1);

    const fetched = service.getJob("tenant_a", created.row.id);
    expect(fetched?.id).toBe(created.row.id);

    const list = service.listJobs("tenant_a");
    expect(list).toHaveLength(1);

    const updated = service.updateJob({
      tenantId: "tenant_a",
      id: created.row.id,
      patch: {
        expectedVersion: 1,
        status: "ready",
        title: "Q4 Executive Report v2",
      },
      nowMs: 1_700_000_001_000,
    });

    expect(updated?.version).toBe(2);
    expect(updated?.status).toBe("ready");
    expect(JSON.parse(updated!.payloadJson).title).toBe(
      "Q4 Executive Report v2",
    );

    const del = service.softDeleteJob({
      tenantId: "tenant_a",
      id: created.row.id,
      nowMs: 1_700_000_002_000,
    });
    expect(del.deleted).toBe(true);
    expect(service.getJob("tenant_a", created.row.id)).toBeNull();
    expect(service.listJobs("tenant_a")).toHaveLength(0);
  });

  it("deduplicates createJob calls with the same tenantId and idempotencyKey", () => {
    const first = service.createJob({
      tenantId: "tenant_a",
      idempotencyKey: "idem-dup-1",
      input: baseDoc,
    });
    const second = service.createJob({
      tenantId: "tenant_a",
      idempotencyKey: "idem-dup-1",
      input: baseDoc,
    });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.row.id).toBe(first.row.id);
    expect(service.listJobs("tenant_a")).toHaveLength(1);
  });

  it("produces byte-identical deterministic PDF SHA-256 digests across repeated renders", () => {
    const first = renderDeterministicPdfBytes(baseDoc);
    const second = renderDeterministicPdfBytes(baseDoc);

    const recomputedHash = crypto
      .createHash("sha256")
      .update(first.pdfBuffer)
      .digest("hex");

    expect(first.pdfSha256).toBe(recomputedHash);
    expect(second.pdfSha256).toBe(first.pdfSha256);
    expect(first.pdfBuffer.equals(second.pdfBuffer)).toBe(true);
    expect(first.pdfBase64).toBe(second.pdfBase64);
    expect(first.byteSize).toBe(first.pdfBuffer.byteLength);
  });

  it("emits valid PDF 1.4 header, xref, trailer, %%EOF, artifact record, and CloudEvent", () => {
    const created = service.createJob({
      tenantId: "tenant_a",
      idempotencyKey: "idem-render-1",
      input: baseDoc,
      nowMs: 1_700_000_000_000,
    });

    const result = service.renderJob({
      tenantId: "tenant_a",
      actorId: "user_1",
      input: { jobId: created.row.id },
      nowMs: 1_700_000_005_000,
    });

    expect(result).not.toBeNull();
    const pdfText = result!.rendered.pdfBuffer.toString("utf8");
    expect(pdfText.startsWith("%PDF-1.4\n")).toBe(true);
    expect(pdfText).toContain("xref\n");
    expect(pdfText).toContain("trailer\n");
    expect(pdfText).toContain("startxref\n");
    expect(pdfText.trimEnd().endsWith("%%EOF")).toBe(true);

    const artifacts = service.listArtifacts("tenant_a", created.row.id);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.pdfSha256).toBe(result!.rendered.pdfSha256);
    expect(artifacts[0]?.byteSize).toBe(result!.rendered.byteSize);

    expect(result!.event.specversion).toBe("1.0");
    expect(result!.event.type).toBe(CLOUD_EVENT_TYPE);
    expect(result!.event.data.contractId).toBe(CONTRACT_ID);
    expect(result!.event.data.pdfSha256).toBe(result!.rendered.pdfSha256);
  });

  it("escapes XSS payloads in serialized HTML preview", () => {
    const malicious = `<script>alert("xss")</script> & 'danger'`;
    expect(escapeHtml(malicious)).toBe(
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;danger&#39;",
    );

    const rendered = renderDeterministicPdfBytes({
      title: malicious,
      brandName: "<b>Brand</b>",
      primaryColorHex: "#0f172a",
      watermark: "<img src=x onerror=alert(1)>",
      sections: [
        {
          heading: "<h1>Heading</h1>",
          body: malicious,
        },
      ],
    });

    expect(rendered.htmlPreview).not.toContain("<script>");
    expect(rendered.htmlPreview).not.toContain("<img src=x");
    expect(rendered.htmlPreview).toContain("&lt;script&gt;");
    expect(rendered.htmlPreview).toContain("&lt;img src=x");
  });

  it("throws OptimisticLockError on stale expectedVersion", () => {
    const created = service.createJob({
      tenantId: "tenant_a",
      idempotencyKey: "idem-lock-1",
      input: baseDoc,
    });

    service.updateJob({
      tenantId: "tenant_a",
      id: created.row.id,
      patch: { expectedVersion: 1, status: "processing" },
    });

    try {
      service.updateJob({
        tenantId: "tenant_a",
        id: created.row.id,
        patch: { expectedVersion: 1, status: "ready" },
      });
      expect.unreachable("Expected OptimisticLockError to be thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(OptimisticLockError);
      expect((error as OptimisticLockError).code).toBe("VERSION_CONFLICT");
    }
  });

  it("enforces strict cross-tenant isolation across reads, updates, deletes, and renders", () => {
    const created = service.createJob({
      tenantId: "tenant_a",
      idempotencyKey: "idem-tenant-1",
      input: baseDoc,
    });
    service.renderJob({
      tenantId: "tenant_a",
      input: { jobId: created.row.id },
    });

    expect(service.getJob("tenant_b", created.row.id)).toBeNull();
    expect(service.listJobs("tenant_b")).toHaveLength(0);
    expect(
      service.updateJob({
        tenantId: "tenant_b",
        id: created.row.id,
        patch: { expectedVersion: 1, title: "Hijacked" },
      }),
    ).toBeNull();
    expect(
      service.softDeleteJob({ tenantId: "tenant_b", id: created.row.id }),
    ).toEqual({ deleted: false });
    expect(
      service.renderJob({
        tenantId: "tenant_b",
        input: { jobId: created.row.id },
      }),
    ).toBeNull();
    expect(service.listArtifacts("tenant_b", created.row.id)).toHaveLength(0);
  });

  it("formats SSE stream with job snapshot and CloudEvent frames", () => {
    const created = service.createJob({
      tenantId: "tenant_a",
      idempotencyKey: "idem-sse-1",
      input: baseDoc,
    });
    service.renderJob({
      tenantId: "tenant_a",
      input: { jobId: created.row.id },
    });

    const sse = service.streamSse("tenant_a", created.row.id);
    expect(sse).toContain("event: job.snapshot");
    expect(sse).toContain(`event: ${CLOUD_EVENT_TYPE}`);
    expect(sse).toContain(created.row.id);

    const missingSse = service.streamSse("tenant_b", created.row.id);
    expect(missingSse).toContain("event: error");
    expect(missingSse).toContain("NOT_FOUND");
  });
});
