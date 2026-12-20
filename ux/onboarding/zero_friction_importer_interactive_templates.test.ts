import { beforeEach, describe, expect, it } from "vitest";
import { websiteBuilderOnboardingProgressF19 } from "../../src/db/prod_schema";
import {
  createProdSqliteDb,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  assertValidStageTransition,
  F19_CONTRACT,
  OnboardingTransitionError,
  parseAndHydrateImport,
  STARTER_TEMPLATES,
} from "./zero_friction_importer_interactive_templates_adapter";
import { ZeroFrictionImporterOnboardingService } from "./zero_friction_importer_interactive_templates_service";

function createTestService() {
  const db = createProdSqliteDb(":memory:");
  const repo = new DrizzleFeatureStateRepository(
    db,
    websiteBuilderOnboardingProgressF19,
  );
  const usageLedger = new DrizzleUsageLedgerRepository(db);
  const breaker = new TenantCircuitBreaker();
  const service = new ZeroFrictionImporterOnboardingService(
    repo,
    usageLedger,
    breaker,
  );
  return { db, repo, usageLedger, breaker, service };
}

describe("R36-F19 Zero-Friction Importer & Interactive Templates", () => {
  let service: ZeroFrictionImporterOnboardingService;

  beforeEach(() => {
    ({ service } = createTestService());
  });

  it("hydrates HTML, JSON, and Figma imports and strips XSS payloads", () => {
    const htmlPreview = parseAndHydrateImport({
      sourceType: "html_bundle",
      templateId: "saas-landing-v1",
      rawManifest:
        '<html><head><title>Acme Home</title><script>alert("xss")</script></head>' +
        '<body><header data-component="TopNav" onclick="steal()">' +
        '<a href="/about">About</a><a href="javascript:void(0)">Bad</a>' +
        "</header></body></html>",
      brandTokens: { "--color-primary": "#111827" },
    });

    expect(htmlPreview.removedXssCount).toBeGreaterThanOrEqual(3);
    expect(htmlPreview.sanitizedHtmlSnippet).not.toMatch(/<script/i);
    expect(htmlPreview.sanitizedHtmlSnippet).not.toMatch(/onclick=/i);
    expect(htmlPreview.sanitizedHtmlSnippet).not.toMatch(/javascript:/i);
    expect(htmlPreview.detectedRoutes).toContain("/about");
    expect(htmlPreview.detectedComponents).toContain("TopNav");
    expect(htmlPreview.brandTokens["--color-primary"]).toBe("#111827");
    expect(htmlPreview.blueprintDigestSha256).toMatch(/^[a-f0-9]{64}$/);

    const figmaPreview = parseAndHydrateImport({
      sourceType: "figma_json",
      templateId: "ai-dashboard-v1",
      rawManifest: JSON.stringify({
        frames: ["OverviewFrame", "MetricsFrame"],
        nodes: ["PromptInput", "UsageChart"],
      }),
    });
    expect(figmaPreview.detectedPages).toContain("OverviewFrame");
    expect(figmaPreview.detectedComponents).toContain("PromptInput");
    expect(Object.keys(STARTER_TEMPLATES)).toEqual(
      expect.arrayContaining([
        "saas-landing-v1",
        "ai-dashboard-v1",
        "ecommerce-store-v1",
        "docs-portal-v1",
      ]),
    );
  });

  it("enforces valid and invalid progressive disclosure stage transitions", () => {
    expect(() =>
      assertValidStageTransition("welcome", "imported"),
    ).not.toThrow();
    expect(() =>
      assertValidStageTransition("imported", "configured"),
    ).not.toThrow();
    expect(() =>
      assertValidStageTransition("configured", "launched"),
    ).not.toThrow();
    expect(() =>
      assertValidStageTransition("imported", "degraded_fallback"),
    ).not.toThrow();

    expect(() =>
      assertValidStageTransition("welcome", "launched"),
    ).toThrowError(OnboardingTransitionError);
    expect(() =>
      assertValidStageTransition("launched", "welcome"),
    ).toThrowError(OnboardingTransitionError);

    try {
      assertValidStageTransition("welcome", "launched");
    } catch (err) {
      expect(err).toBeInstanceOf(OnboardingTransitionError);
      expect((err as OnboardingTransitionError).code).toBe(
        "INVALID_STAGE_TRANSITION",
      );
    }
  });

  it("validates LCP < 1200ms SLA budget on starter templates", async () => {
    const previewRes = await service.previewImport({
      tenantId: "tenant-lcp",
      actorId: "user-1",
      input: {
        sourceType: "starter_template",
        templateId: "docs-portal-v1",
        rawManifest: JSON.stringify({ pages: ["Intro"], routes: ["/intro"] }),
        brandTokens: {},
      },
    });

    expect(previewRes.contract).toBe(F19_CONTRACT);
    expect(previewRes.preview.lcpBudgetMs).toBe(1200);
    expect(previewRes.preview.estimatedLcpMs).toBeLessThan(1200);
    expect(previewRes.preview.lcpSlaPassed).toBe(true);
  });

  it("deduplicates creates with the same idempotencyKey", async () => {
    const first = await service.create({
      tenantId: "tenant-idem",
      actorId: "user-1",
      idempotencyKey: "idem-f19-001",
      input: {
        projectName: "Launch Site",
        sourceType: "github_repo",
        templateId: "saas-landing-v1",
        rawManifest: JSON.stringify({
          files: ["src/pages/index.tsx", "src/components/Hero.tsx"],
        }),
        brandTokens: {},
        targetStage: "imported",
      },
    });

    const second = await service.create({
      tenantId: "tenant-idem",
      actorId: "user-1",
      idempotencyKey: "idem-f19-001",
      input: {
        projectName: "Launch Site",
        sourceType: "github_repo",
        templateId: "saas-landing-v1",
        rawManifest: JSON.stringify({
          files: ["src/pages/index.tsx", "src/components/Hero.tsx"],
        }),
        brandTokens: {},
        targetStage: "imported",
      },
    });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.row.id).toBe(first.row.id);
    expect(first.event.type).toBe(
      "com.atelier.r36.zero_friction_importer_interactive_templates.v1",
    );
  });

  it("throws OptimisticLockError on stale expectedVersion during update", async () => {
    const created = await service.create({
      tenantId: "tenant-lock",
      actorId: "user-1",
      idempotencyKey: "idem-lock-001",
      input: {
        projectName: "Storefront",
        sourceType: "starter_template",
        templateId: "ecommerce-store-v1",
        rawManifest: JSON.stringify({ pages: ["Home"] }),
        brandTokens: {},
        targetStage: "imported",
      },
    });

    const updated = await service.update({
      tenantId: "tenant-lock",
      actorId: "user-1",
      id: created.row.id,
      input: {
        expectedVersion: created.row.version,
        nextStage: "configured",
        brandTokens: { "--color-primary": "#DC2626" },
      },
    });
    expect(updated.row.version).toBe(created.row.version + 1);

    await expect(
      service.update({
        tenantId: "tenant-lock",
        actorId: "user-1",
        id: created.row.id,
        input: {
          expectedVersion: created.row.version,
          nextStage: "launched",
        },
      }),
    ).rejects.toBeInstanceOf(OptimisticLockError);
  });

  it("supports degraded fallback creation and streams SSE state events", async () => {
    const degraded = await service.create({
      tenantId: "tenant-deg",
      actorId: "user-2",
      idempotencyKey: "idem-deg-001",
      input: {
        projectName: "Fallback App",
        sourceType: "html_bundle",
        templateId: "saas-landing-v1",
        rawManifest: "<html><body><main>Hello</main></body></html>",
        brandTokens: {},
        targetStage: "imported",
        simulateDegraded: true,
      },
    });

    expect(degraded.degraded).toBe(true);
    expect(degraded.row.status).toBe("degraded_fallback");

    const sse = await service.streamSse("tenant-deg", degraded.row.id);
    expect(sse).toContain("event: onboarding.degraded");
    expect(sse).toContain('"degraded":true');
    expect(sse).toContain(`"featureId":"R36-F19"`);
  });
});
