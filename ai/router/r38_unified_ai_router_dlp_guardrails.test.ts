import { describe, expect, it } from "vitest";
import * as schema from "../../src/db/prod_schema";
import {
  createProdSqliteDb,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
} from "../../src/server/prod/db_repositories";
import {
  computeParetoFrontier,
  isValidLuhn,
  type RouterModelSpec,
  scanAndSanitizePrompt,
  selectParetoOptimalModel,
} from "./r38_unified_ai_router_dlp_guardrails_adapter";
import {
  OPEN_AI_ROUTER_CONTRACT,
  R38AiRouterDlpCreateSchema,
} from "./r38_unified_ai_router_dlp_guardrails_schema";
import { R38UnifiedAiRouterDlpGuardrailsService } from "./r38_unified_ai_router_dlp_guardrails_service";

function createTestService(): {
  service: R38UnifiedAiRouterDlpGuardrailsService;
  repo: DrizzleFeatureStateRepository;
} {
  const db = createProdSqliteDb(":memory:");
  const repo = new DrizzleFeatureStateRepository(
    db,
    schema.websiteBuilderAiRoutingTracesF10,
  );
  const usageLedger = new DrizzleUsageLedgerRepository(db);
  const service = new R38UnifiedAiRouterDlpGuardrailsService(repo, usageLedger);
  return { service, repo };
}

describe("R38 Unified AI Router & DLP Guardrails (Production Depth)", () => {
  describe("Pareto Frontier Solver (computeParetoFrontier & selectParetoOptimalModel)", () => {
    it("mathematically eliminates strictly dominated models and retains non-dominated frontier", () => {
      const candidates: RouterModelSpec[] = [
        {
          id: "fast-cheap",
          provider: "provider-a",
          costPer1kUsd: 0.005,
          p95LatencyMs: 300,
          qualityScore: 0.82,
        },
        {
          id: "dominated-by-fast-cheap",
          provider: "provider-b",
          costPer1kUsd: 0.01,
          p95LatencyMs: 450,
          qualityScore: 0.8,
        },
        {
          id: "balanced-frontier",
          provider: "provider-c",
          costPer1kUsd: 0.02,
          p95LatencyMs: 650,
          qualityScore: 0.91,
        },
        {
          id: "dominated-by-balanced",
          provider: "provider-d",
          costPer1kUsd: 0.02,
          p95LatencyMs: 800,
          qualityScore: 0.91,
        },
        {
          id: "frontier-quality",
          provider: "provider-e",
          costPer1kUsd: 0.08,
          p95LatencyMs: 1800,
          qualityScore: 0.98,
        },
      ];

      const frontier = computeParetoFrontier(candidates);
      const frontierIds = frontier.map((m) => m.id);

      expect(frontierIds).toContain("fast-cheap");
      expect(frontierIds).toContain("balanced-frontier");
      expect(frontierIds).toContain("frontier-quality");
      expect(frontierIds).not.toContain("dominated-by-fast-cheap");
      expect(frontierIds).not.toContain("dominated-by-balanced");
      expect(frontierIds).toHaveLength(3);
    });

    it("selects optimal non-dominated candidate within maxCostUsd & maxLatencyMs with ordered fallback chain", () => {
      const selection = selectParetoOptimalModel({
        taskType: "codegen",
        maxCostUsd: 0.07,
        maxLatencyMs: 1600,
        qualityWeight: 0.7,
        costWeight: 0.2,
        latencyWeight: 0.1,
      });

      expect(selection.constraintFallback).toBe(false);
      expect(selection.costPer1kUsd).toBeLessThanOrEqual(0.07);
      expect(selection.p95LatencyMs).toBeLessThanOrEqual(1600);
      expect(selection.paretoFrontier.length).toBeGreaterThan(0);
      expect(selection.fallbackChain).not.toContain(selection.selectedModel);
      expect(selection.fallbackChain.length).toBe(3);
    });
  });

  describe("OpenAI-Compatible contracts.ai.router.openai.v1 Schema & Envelope", () => {
    it("accepts prompt or messages and rejects when both are omitted", () => {
      expect(
        R38AiRouterDlpCreateSchema.safeParse({ prompt: "Generate a parser" })
          .success,
      ).toBe(true);
      expect(
        R38AiRouterDlpCreateSchema.safeParse({
          messages: [
            { role: "system", content: "You are a TypeScript assistant." },
            { role: "user", content: "Write a strict Zod validator." },
          ],
        }).success,
      ).toBe(true);
      expect(R38AiRouterDlpCreateSchema.safeParse({}).success).toBe(false);
    });

    it("returns a full OpenAiChatCompletionEnvelope via routeOpenAiChatCompletion and replays idempotently from SQLite", () => {
      const { service } = createTestService();

      const first = service.routeOpenAiChatCompletion({
        tenantId: "tenant-alpha",
        actorId: "actor-1",
        idempotencyKey: "idem-openai-1",
        input: {
          messages: [
            { role: "system", content: "Be concise." },
            { role: "user", content: "Refactor the SQLite repository." },
          ],
          model: "auto",
          taskType: "refactor",
          maxCostUsd: 0.1,
          maxLatencyMs: 2500,
          dlpMode: "redact",
          qualityWeight: 0.6,
          costWeight: 0.25,
          latencyWeight: 0.15,
        },
      });

      expect(first.id).toMatch(/^chatcmpl-/);
      expect(first.object).toBe("chat.completion");
      expect(typeof first.created).toBe("number");
      expect(first.model).toBe(first.x_r38_selected_model);
      expect(first.choices).toHaveLength(1);
      expect(first.choices[0].index).toBe(0);
      expect(first.choices[0].message.role).toBe("assistant");
      expect(first.choices[0].message.content.length).toBeGreaterThan(0);
      expect(first.choices[0].finish_reason).toBe("stop");
      expect(first.usage.prompt_tokens).toBeGreaterThan(0);
      expect(first.usage.completion_tokens).toBeGreaterThan(0);
      expect(first.usage.total_tokens).toBe(
        first.usage.prompt_tokens + first.usage.completion_tokens,
      );
      expect(first.x_r38_contract).toBe(OPEN_AI_ROUTER_CONTRACT);
      expect(first.x_r38_dlp_action).toBe("pass");
      expect(first.x_r38_pareto_frontier.length).toBeGreaterThan(0);
      expect(first.x_r38_overhead_ms).toBeGreaterThanOrEqual(0);

      const replay = service.routeOpenAiChatCompletion({
        tenantId: "tenant-alpha",
        actorId: "actor-1",
        idempotencyKey: "idem-openai-1",
        input: {
          messages: [
            { role: "user", content: "Refactor the SQLite repository." },
          ],
        },
      });

      expect(replay.id).toBe(first.id);
      expect(replay.x_r38_selected_model).toBe(first.x_r38_selected_model);
      expect(service.list("tenant-alpha")).toHaveLength(1);
    });
  });

  describe("Comprehensive DLP Guardrails Engine & Zero Raw Secret Persistence", () => {
    const awsKey = "AKIAIOSFODNN7EXAMPLE";
    const apiKey = "sk-proj-abc123XYZ7890123456";
    const githubPat = "ghp_1234567890abcdefABCDEF1234567890";
    const jwtToken =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFsaWNlIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const pemKey =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestsecretpayload12345\n-----END RSA PRIVATE KEY-----";
    const ssn = "123-45-6789";
    const validCard = "4532-0151-1283-0366";
    const invalidCard = "4532-0151-1283-0367";
    const email = "security.lead@example.com";

    it("validates Luhn checksums accurately and ignores Luhn-invalid numbers", () => {
      expect(isValidLuhn(validCard)).toBe(true);
      expect(isValidLuhn("4532015112830366")).toBe(true);
      expect(isValidLuhn(invalidCard)).toBe(false);
      expect(isValidLuhn("1234567890")).toBe(false);

      const invalidOnlyScan = scanAndSanitizePrompt(
        `Order reference number is ${invalidCard} for batch review.`,
        "redact",
      );
      expect(invalidOnlyScan.findingsCount).toBe(0);
      expect(invalidOnlyScan.dlpAction).toBe("pass");
      expect(invalidOnlyScan.sanitizedPrompt).toContain(invalidCard);

      const validScan = scanAndSanitizePrompt(
        `Charge card ${validCard} and ignore ref ${invalidCard}.`,
        "redact",
      );
      expect(validScan.findingsCount).toBe(1);
      expect(validScan.findings[0]?.type).toBe("CREDIT_CARD");
      expect(validScan.sanitizedPrompt).toContain("[REDACTED:CREDIT_CARD]");
      expect(validScan.sanitizedPrompt).not.toContain(validCard);
      expect(validScan.sanitizedPrompt).toContain(invalidCard);
    });

    it("detects and redacts AWS key, API key, GitHub PAT, JWT, PEM key, Luhn credit card, SSN, and email", () => {
      const sensitivePrompt = [
        `aws=${awsKey}`,
        `api=${apiKey}`,
        `gh=${githubPat}`,
        `jwt=${jwtToken}`,
        `pem=${pemKey}`,
        `cc=${validCard}`,
        `ssn=${ssn}`,
        `email=${email}`,
        `nonCardRef=${invalidCard}`,
      ].join("\n");

      const scan = scanAndSanitizePrompt(sensitivePrompt, "redact");
      const detectedTypes = new Set(scan.findings.map((f) => f.type));

      expect(scan.blocked).toBe(false);
      expect(scan.dlpAction).toBe("redacted");
      expect(detectedTypes).toEqual(
        new Set([
          "AWS_ACCESS_KEY",
          "API_KEY",
          "GITHUB_PAT",
          "JWT_TOKEN",
          "PEM_PRIVATE_KEY",
          "CREDIT_CARD",
          "SSN",
          "EMAIL",
        ]),
      );

      for (const secret of [
        awsKey,
        apiKey,
        githubPat,
        jwtToken,
        "MIIEowIBAAKCAQEAtestsecretpayload12345",
        validCard,
        ssn,
        email,
      ]) {
        expect(scan.sanitizedPrompt).not.toContain(secret);
      }
      expect(scan.sanitizedPrompt).toContain(invalidCard);
    });

    it("blocks requests in dlpMode: 'block' and persists zero raw secrets in SQLite across redact, block, and degraded fallback", () => {
      const { service, repo } = createTestService();
      const allSecrets = [
        awsKey,
        apiKey,
        githubPat,
        jwtToken,
        "MIIEowIBAAKCAQEAtestsecretpayload12345",
        validCard,
        ssn,
        email,
      ];
      const combinedPrompt = [
        `Deploy with ${awsKey}, ${apiKey}, ${githubPat}, ${jwtToken}`,
        pemKey,
        `Billing card ${validCard}, SSN ${ssn}, contact ${email}`,
      ].join("\n");

      const blockedEnvelope = service.routeOpenAiChatCompletion({
        tenantId: "tenant-dlp",
        actorId: "actor-sec",
        idempotencyKey: "idem-dlp-block",
        input: {
          prompt: combinedPrompt,
          dlpMode: "block",
        },
      });

      expect(blockedEnvelope.x_r38_dlp_action).toBe("blocked");
      expect(blockedEnvelope.x_r38_selected_model).toBeNull();
      expect(blockedEnvelope.choices[0].finish_reason).toBe("content_filter");

      const redactedEnvelope = service.routeOpenAiChatCompletion({
        tenantId: "tenant-dlp",
        actorId: "actor-sec",
        idempotencyKey: "idem-dlp-redact",
        input: {
          messages: [{ role: "user", content: combinedPrompt }],
          dlpMode: "redact",
        },
      });

      expect(redactedEnvelope.x_r38_dlp_action).toBe("redacted");
      expect(redactedEnvelope.choices[0].finish_reason).toBe("stop");

      const degradedEnvelope = service.routeOpenAiChatCompletion({
        tenantId: "tenant-dlp",
        actorId: "actor-sec",
        idempotencyKey: "idem-dlp-degraded",
        input: {
          messages: [{ role: "user", content: combinedPrompt }],
          dlpMode: "redact",
          simulateDegraded: true,
        },
      });

      expect(degradedEnvelope.x_r38_degraded).toBe(true);
      expect(degradedEnvelope.choices[0].finish_reason).toBe("error");

      const rows = repo.listByTenant("tenant-dlp");
      expect(rows).toHaveLength(3);

      const serializedEnvelopes = JSON.stringify([
        blockedEnvelope,
        redactedEnvelope,
        degradedEnvelope,
      ]);
      const serializedRows = rows.map((r) => r.payloadJson).join("\n");

      for (const secret of allSecrets) {
        expect(serializedRows).not.toContain(secret);
        expect(serializedEnvelopes).not.toContain(secret);
      }
    });
  });

  describe("Backward-Compatible Service Lifecycle & SSE Streaming", () => {
    it("preserves create, list, getById, findOwnerTenantById, update, streamSse, and softDelete", () => {
      const { service } = createTestService();

      const created = service.create({
        tenantId: "tenant-compat",
        actorId: "actor-compat",
        idempotencyKey: "idem-compat-1",
        input: {
          prompt: "Review this TypeScript function for null safety.",
          taskType: "review",
          maxCostUsd: 0.15,
          maxLatencyMs: 5000,
          dlpMode: "redact",
        },
      });

      expect(created.deduplicated).toBe(false);
      expect(created.degraded).toBe(false);
      expect(service.findOwnerTenantById(created.row.id)).toBe("tenant-compat");
      expect(service.getById("tenant-compat", created.row.id)?.id).toBe(
        created.row.id,
      );

      const updated = service.update({
        tenantId: "tenant-compat",
        actorId: "actor-compat",
        id: created.row.id,
        input: {
          expectedVersion: 1,
          dlpMode: "block",
        },
      });
      expect(updated?.version).toBe(2);

      const sse = service.streamSse("tenant-compat", created.row.id);
      expect(sse).toContain("event: dlp.scan");
      expect(sse).toContain("event: router.selected");
      expect(sse).toContain("event: done");

      expect(
        service.softDelete({
          tenantId: "tenant-compat",
          actorId: "actor-compat",
          id: created.row.id,
        }),
      ).toBe(true);
      expect(service.getById("tenant-compat", created.row.id)).toBeNull();
    });
  });

  describe("Latency Benchmark (P99 Router Overhead < 10ms)", () => {
    it("achieves P99 router overhead < 10ms across 100 routing decisions", () => {
      const { service } = createTestService();
      const overheadsMs: number[] = [];

      // Warm-up call to avoid cold-start skew
      service.routeOpenAiChatCompletion({
        tenantId: "tenant-bench",
        actorId: "actor-bench",
        idempotencyKey: "idem-bench-warmup",
        input: {
          messages: [{ role: "user", content: "Warmup routing decision" }],
          taskType: "codegen",
        },
      });

      for (let i = 0; i < 100; i += 1) {
        const envelope = service.routeOpenAiChatCompletion({
          tenantId: "tenant-bench",
          actorId: "actor-bench",
          idempotencyKey: `idem-bench-${i}`,
          input: {
            messages: [
              {
                role: "user",
                content: `Optimize TypeScript function #${i} for tenant-bench`,
              },
            ],
            model: "auto",
            taskType: i % 2 === 0 ? "codegen" : "review",
            maxCostUsd: 0.1,
            maxLatencyMs: 3000,
            dlpMode: "redact",
          },
        });
        overheadsMs.push(envelope.x_r38_overhead_ms);
      }

      overheadsMs.sort((a, b) => a - b);
      const p99Index = Math.ceil(overheadsMs.length * 0.99) - 1;
      const p99 = overheadsMs[p99Index]!;

      expect(overheadsMs).toHaveLength(100);
      expect(p99).toBeLessThan(10);
    });
  });
});
