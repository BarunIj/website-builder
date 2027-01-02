import * as React from "react";
import { FeaturePanel, type FeatureControls } from "./feature-panel";

export type Batch1FeatureKey =
  | "f01"
  | "f02"
  | "f03"
  | "f04"
  | "f05"
  | "f06"
  | "f07"
  | "f08"
  | "f09"
  | "f10"
  | "f11"
  | "f12"
  | "f13"
  | "f14"
  | "f15"
  | "f16"
  | "f17"
  | "f18"
  | "f19"
  | "f20"
  | "f21"
  | "f22"
  | "f23"
  | "f24"
  | "f25"
  | "f26"
  | "f27"
  | "f28"
  | "f29"
  | "f30"
  | "f31"
  | "f32"
  | "f33"
  | "f34"
  | "f35"
  | "f36"
  | "f37"
  | "f38"
  | "f39"
  | "f40"
  | "f41"
  | "f42"
  | "f43"
  | "f44"
  | "f45"
  | "f46"
  | "f47"
  | "f48"
  | "f49"
  | "f50"
  | "f51"
  | "f52"
  | "f53"
  | "f54"
  | "f55"
  | "f56"
  | "f57"
  | "f58"
  | "f59"
  | "f60"
  | "f61"
  | "f62"
  | "f63"
  | "f64"
  | "f65"
  | "f66"
  | "f67"
  | "f68"
  | "f69"
  | "f70"
  | "f71"
  | "f72"
  | "f73"
  | "f74"
  | "f75"
  | "f76"
  | "f77"
  | "f78"
  | "f79"
  | "f80";

export interface ProdRecordView {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  status: string;
  version: number;
  auditChecksum: string;
  updatedAt: number;
}

interface FeatureEndpointMeta extends FeatureControls {
  key: Batch1FeatureKey;
  code: string;
  label: string;
  endpoint: string;
  defaultPayload: () => Record<string, unknown>;
}

export const BATCH1_ENDPOINTS: readonly FeatureEndpointMeta[] = [
  {
    key: "f01",
    Toolbar: ({ run, disabled }) => (
      <button disabled={disabled} onClick={() => run("POST", "/draft")}>
        Draft locally
      </button>
    ),
    RowControls: ({ run, disabled, item }) => (
      <button
        disabled={disabled}
        onClick={() =>
          run("POST", "/" + item.id + "/restore", item, {
            expectedVersion: item.version,
          })
        }
      >
        Restore checkpoint
      </button>
    ),
    code: "R36-F01",
    label: "Local-First AI App Codegen",
    endpoint: "/api/v2/website_builder/local-first-full-stack-ai-app-codegen",
    defaultPayload: () => ({
      appName: "atelier-app",
      prompt: "Generate responsive SaaS landing page",
      framework: "react-vite",
      tasks: [{ id: "root", dependsOn: [], targetPath: "src/App.tsx" }],
    }),
  },
  {
    key: "f02",
    Toolbar: ({ run, disabled }) => (
      <button
        type="button"
        disabled={disabled}
        onClick={() => run("POST", "/generate")}
      >
        Generate diff
      </button>
    ),
    code: "R36-F02",
    label: "R38 Multi-Model Coding Router & Diffs",
    endpoint: "/api/v2/website_builder/r38-multi-model-coding-router-diffs",
    defaultPayload: () => ({
      prompt: "Refactor router hooks",
      targetModel: "claude-sonnet-4",
      files: [
        {
          path: "src/router.ts",
          originalContent: "export const a = 1;",
          patchedContent: "export const a = 2;",
        },
      ],
    }),
  },
  {
    key: "f03",
    RowControls: ({ run, disabled, item, watchUrl, apiKey }) => (
      <Selection
        refresh={() => run()}
        watchUrl={watchUrl}
        apiKey={apiKey}
        item={item}
        disabled={disabled}
        onChange={(action) => run("PATCH", "/" + item.id, item, action)}
      />
    ),
    code: "R36-F03",
    label: "AST-Tagged Visual Click-to-Edit",
    endpoint: "/api/v2/website_builder/ast-tagged-visual-click-to-edit-mode",
    defaultPayload: () => ({
      filePath: "src/pages/home.tsx",
      astNodeId: "dyad:home:hero-title",
      source:
        'export function Home(){return <h1 data-dyad-id="dyad:home:hero-title" title="Home">Home</h1>}',
      lamportClock: 1,
      operations: [{ prop: "className", nextValue: "text-3xl font-bold" }],
    }),
  },
  {
    key: "f04",
    RowControls: ({ run, disabled, item }) => {
      const perform = (action: string) =>
        run("POST", "/" + item.id + "/" + action, item, {
          expectedVersion: item.version,
        });
      return (
        <>
          <button disabled={disabled} onClick={() => perform("analyze")}>
            Review table access
          </button>
          {item.status === "planned" && (
            <button disabled={disabled} onClick={() => perform("provision")}>
              Provision database
            </button>
          )}
          {item.status === "wired" && (
            <button disabled={disabled} onClick={() => perform("notify")}>
              Retry signed notification
            </button>
          )}
        </>
      );
    },
    code: "R36-F04",
    label: "One-Click Postgres/Supabase/Auth Wiring",
    endpoint: "/api/v2/website_builder/one-click-postgres-supabase-auth-wiring",
    defaultPayload: () => ({
      projectName: "atelier-prod",
      provider: "supabase",
      authStrategy: "oauth_pkce",
      enableRls: true,
      connectionUri: "secret://workspace",
      tables: ["users", "projects"],
    }),
  },
  {
    key: "f05",
    RowControls: function PreviewControls({ run, disabled, item }) {
      const [source, setSource] = React.useState("<h1>Hello</h1>");
      return (
        <>
          <label>
            index.html
            <textarea
              value={source}
              onChange={(e) => setSource(e.target.value)}
            />
          </label>
          {["start", "reload", "stop"].map((op) => (
            <button
              key={op}
              disabled={disabled}
              onClick={() =>
                run("POST", "/" + item.id + "/" + op, item, {
                  expectedVersion: item.version,
                  ...(op === "stop" ? {} : { source }),
                })
              }
            >
              {op} preview
            </button>
          ))}
        </>
      );
    },
    code: "R36-F05",
    label: "Live Sandboxed Preview & Hot Reload",
    endpoint: "/api/v2/website_builder/live-sandboxed-preview-hot-reload",
    defaultPayload: () => ({
      appId: "app_main",
      previewPort: 5173,
      hotReloadHash: "sha256-ready-001",
      cspPolicy: "default-src 'self'",
      rules: [
        {
          id: "allow-local",
          dependsOn: [],
          effect: "allow",
          target: "hot_reload",
          pattern: "localhost:5173",
        },
      ],
    }),
  },
  {
    key: "f06",
    RowControls: ({ run, disabled, item }) =>
      item.status === "materialized" ? (
        <button
          disabled={disabled}
          onClick={() =>
            run("POST", "/" + item.id + "/publish", item, {
              expectedVersion: item.version,
            })
          }
        >
          Publish branch and open PR
        </button>
      ) : item.status === "planned" ? (
        <button
          disabled={disabled}
          onClick={() =>
            run("POST", "/" + item.id + "/materialize", item, {
              expectedVersion: item.version,
            })
          }
        >
          Prepare Git branch
        </button>
      ) : null,
    code: "R36-F06",
    label: "Git Branching, PR Sync & Rollback",
    endpoint: "/api/v2/website_builder/git-branching-pr-sync-rollback",
    defaultPayload: () => ({
      repoSlug: "BarunIj/website-builder",
      baseBranch: "main",
      headBranch: "prod/batch-2-f06-f10",
      operation: "pr_sync",
      targetCommitSha: "d60d6d3",
      candidates: [
        {
          sha: "d60d6d3",
          branch: "prod/batch-1-f01-f05",
          title: "Batch 1 production release",
          lexicalRank: 1,
          recencyRank: 1,
          allowedTenantBit: true,
        },
      ],
    }),
  },
  {
    key: "f07",
    RowControls: ({ run, disabled, item }) =>
      item.status === "unhealthy" ? (
        <button
          disabled={disabled}
          onClick={() =>
            run("POST", "/" + item.id + "/rollback", item, {
              expectedVersion: item.version,
            })
          }
        >
          Restore previous deployment
        </button>
      ) : item.status !== "queued" ? null : (
        <button
          disabled={disabled}
          onClick={() =>
            run("POST", "/" + item.id + "/dispatch", item, {
              expectedVersion: item.version,
            })
          }
        >
          Dispatch deployment
        </button>
      ),
    code: "R36-F07",
    label: "One-Click Cloud/Edge Deployment Bridge",
    endpoint: "/api/v2/website_builder/one-click-cloud-edge-deployment-bridge",
    defaultPayload: () => ({
      projectId: "atelier-prod",
      targetProvider: "cloudflare-pages",
      region: "iad",
      artifactDigest: "sha256-artifact-001",
    }),
  },
  {
    key: "f08",
    code: "R36-F08",
    label: "Reusable Component & Starter Registry",
    endpoint: "/api/v2/website_builder/reusable-component-starter-registry",
    defaultPayload: () => ({
      packageName: "@atelier/hero-card",
      semver: "1.0.0",
      abiVersion: "v1",
      capabilities: ["dom-read", "design-tokens"],
      bundleSource:
        "function onRender(ctx) { return { tag: 'section', attrs: { title: String(ctx.props.title || 'Hero') }, children: ['Hero'] }; }",
    }),
  },
  {
    key: "f09",
    deleteLabel: "Revoke",
    code: "R36-F09",
    label: "R22 Authzed ReBAC & Tenant Isolation",
    endpoint: "/api/v2/website_builder/r22-authzed-rebac-tenant-isolation",
    defaultPayload: () => ({
      checkSubject: "user:alice",
      checkRelation: "editor",
      checkObjectType: "project",
      checkObjectId: "proj_1",
      tuples: [
        {
          subject: "user:alice",
          relation: "owner",
          objectType: "project",
          objectId: "proj_1",
          objectTenantId: "one",
        },
      ],
    }),
  },
  {
    key: "f10",
    Toolbar: ({ run, disabled }) => (
      <button disabled={disabled} onClick={() => run("POST", "/stream")}>
        Stream completion
      </button>
    ),
    code: "R36-F10",
    label: "R38 Unified AI Router & DLP Guardrails",
    endpoint: "/api/v2/website_builder/r38-unified-ai-router-dlp-guardrails",
    defaultPayload: () => ({
      prompt: "Refactor the pricing component with Tailwind CSS",
      taskType: "codegen",
      maxCostUsd: 0.15,
      maxLatencyMs: 5000,
      dlpMode: "redact",
    }),
  },
  {
    key: "f11",
    code: "R36-F11",
    label: "R07 Telemetry, Error & Usage Metering",
    endpoint: "/api/v2/website_builder/r07-telemetry-error-usage-metering-hook",
    defaultPayload: () => ({
      serviceName: "website-builder-api",
      windowLabel: "5m",
      sloTargetAvailability: 0.999,
      p95ThresholdMs: 250,
      costAnomalyThresholdUsd: 0.25,
      headSampleRate: 0.1,
      spans: [
        {
          traceId: "trace-ui-0001",
          spanId: "sp-1",
          operation: "POST /codegen",
          statusCode: 200,
          latencyMs: 35,
          costUsd: 0.01,
          error: false,
        },
      ],
    }),
  },
  {
    key: "f12",
    Toolbar: ({ run, disabled }) => (
      <button disabled={disabled} onClick={() => run("GET", "/tools")}>
        List tools
      </button>
    ),
    RowControls: ({ run, disabled, item }) =>
      item.status !== "pending_approval" ? null : (
        <>
          {" "}
          {["approve", "reject"].map((decision) => (
            <button
              key={decision}
              disabled={disabled}
              onClick={() =>
                run("POST", "/" + item.id + "/approve", item, {
                  decision,
                  expectedVersion: item.version,
                })
              }
            >
              {decision}
            </button>
          ))}{" "}
        </>
      ),
    code: "R36-F12",
    label: "Typed MCP Server & Tool-Schema Contract",
    endpoint: "/api/v2/website_builder/typed-mcp-server-tool-schema-contract",
    defaultPayload: () => ({
      name: "add_note",
      arguments: { text: "Release notes for review" },
    }),
  },
  {
    key: "f13",
    Toolbar: ({ run, disabled }) => (
      <button
        disabled={disabled}
        onClick={() => run("POST", "/outbox/poll", undefined, { limit: 1 })}
      >
        Deliver next event
      </button>
    ),
    RowControls: ({ run, disabled, item }) =>
      item.status !== "dead_letter" ? null : (
        <button
          disabled={disabled}
          onClick={() =>
            run("POST", "/outbox/replay", item, {
              eventId: (item.payload as { eventId: string }).eventId,
            })
          }
        >
          Replay failed delivery
        </button>
      ),
    code: "R36-F13",
    label: "R03 CloudEvents & Durable Workflow Bridge",
    endpoint: "/api/v2/website_builder/r03-cloudevents-durable-workflow-bridge",
    defaultPayload: () => ({
      workflowId: "wf_deploy_notify",
      targetUrl: "https://workflows.example.com/hook",
      eventType: "com.atelier.r36.deploy.completed.v1",
      data: { projectId: "atelier-prod", env: "production" },
      maxRetries: 3,
    }),
  },
  {
    key: "f14",
    Toolbar: function Search({ run, disabled }) {
      const [query, setQuery] = React.useState("");
      return (
        <>
          <label>
            Search authorized documents
            <input value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
          <button
            type="button"
            disabled={disabled || !query.trim()}
            onClick={() =>
              run("POST", "/search", undefined, { query: query.trim() })
            }
          >
            Search documents
          </button>
        </>
      );
    },
    code: "R36-F14",
    label: "R24 Hybrid Lexical-Vector Search Adapter",
    endpoint:
      "/api/v2/website_builder/r24-hybrid-lexical-vector-search-adapter",
    defaultPayload: () => ({
      indexName: "docs_main",
      documents: [
        {
          docId: "doc-1",
          title: "CloudEdge Deployments",
          content:
            "One-click Cloudflare Pages and Vercel edge deployment guide",
        },
      ],
      query: "Cloudflare edge deployment",
      topK: 5,
    }),
  },
  {
    key: "f15",
    code: "R36-F15",
    label: "Automated Contract, Load & Regression CI",
    endpoint:
      "/api/v2/website_builder/automated-contract-load-regression-ci-suite",
    defaultPayload: () => ({
      suiteName: "",
      baselineContract: [],
      candidateContract: [],
      idorProbes: [],
      loadSamples: [],
    }),
  },
  {
    key: "f16",
    code: "R36-F16",
    label: "Frozen v1.0 OpenAPI/gRPC & Typed SDKs",
    endpoint:
      "/api/v2/website_builder/frozen-v1-0-openapi-grpc-typed-client-sdks",
    defaultPayload: () => ({
      contractVersion: "v1.0.0",
      serviceName: "website-builder",
      targetLanguages: ["typescript", "grpc_proto3"],
      endpoints: [
        {
          operationId: "listProjects",
          method: "GET",
          path: "/api/v1/projects",
          summary: "List projects",
          requestFields: {},
          responseFields: { id: "string" },
          requiredScopes: ["read:projects"],
        },
      ],
      grantedScopes: ["read:projects"],
      freezeContract: true,
    }),
  },
  {
    key: "f17",
    canUpdate: (item) => item.status === "planned",
    RowControls: ({ run, disabled, item }) => {
      if (item.status === "restored")
        return (
          <span>
            Recovery verified. Open Inspect for the restored table and digest.
          </span>
        );
      if (item.status !== "planned" && item.status !== "verified") return null;
      const recovering = item.status === "verified";
      return (
        <button
          disabled={disabled}
          onClick={() =>
            run(
              "POST",
              "/" + item.id + (recovering ? "/restore" : "/backup"),
              item,
              { expectedVersion: item.version },
            )
          }
        >
          {recovering ? "Restore to isolated table" : "Back up partition"}
        </button>
      );
    },
    code: "R36-F17",
    label: "Postgres/Object-Store Partitioning & Backup",
    endpoint:
      "/api/v2/website_builder/postgres-object-store-partitioning-backup",
    defaultPayload: () => ({
      tableName: "events_log",
      shardCount: 16,
      rangeGranularity: "monthly",
      timestampIso: "2026-12-19T12:00:00.000Z",
      retentionDays: 90,
    }),
  },
  {
    key: "f18",
    code: "R36-F18",
    label: "R08 Zero-Knowledge E2EE Sensitive Vault",
    endpoint:
      "/api/v2/website_builder/r08-zero-knowledge-e2ee-sensitive-vault-mode",
    defaultPayload: () => ({
      vaultKeyId: "db-master-key",
      plaintextSecret: "demo-secret-value",
      clientPassphrase: "demo-passphrase-min-length",
      allowedSubjects: ["actor:owner"],
      keyVersion: 1,
    }),
  },
  {
    key: "f19",
    code: "R36-F19",
    label: "Zero-Friction Importer & Interactive Templates",
    endpoint:
      "/api/v2/website_builder/zero-friction-importer-interactive-templates",
    defaultPayload: () => ({
      projectName: "Starter Site",
      sourceType: "html_bundle",
      templateId: "saas-landing-v1",
      rawManifest: "<main><h1>Starter</h1></main>",
      brandTokens: { primary: "#2563eb" },
      targetStage: "imported",
    }),
  },
  {
    key: "f20",
    Toolbar: ({ run, disabled }) => (
      <>
        <button
          disabled={disabled}
          onClick={() => run("POST", "/checkout", undefined, {})}
        >
          Upgrade
        </button>
        <button
          disabled={disabled}
          onClick={() => run("POST", "/portal", undefined, {})}
        >
          Manage or cancel
        </button>
        <button disabled={disabled} onClick={() => run("GET", "/entitlement")}>
          Check quota
        </button>
      </>
    ),
    code: "R36-F20",
    label: "Stripe/Usage Metering & Self-Serve Billing",
    endpoint:
      "/api/v2/website_builder/stripe-usage-metering-self-serve-billing",
    defaultPayload: () => ({
      windowKey: new Date().toISOString().slice(0, 7),
      usageQuantity: 1,
    }),
  },
  {
    key: "f21",
    code: "R36-F21",
    label: "Edge Caching, Streaming & Latency Optimization",
    endpoint:
      "/api/v2/website_builder/edge-caching-streaming-latency-optimization",
    defaultPayload: () => ({
      policyName: "Homepage Edge Cache",
      routePattern: "/sites/*",
      ttlSeconds: 300,
      staleWhileRevalidateSeconds: 60,
      maxEntries: 1000,
      singleflightEnabled: true,
      surrogateTags: ["site:home"],
      baselineP95Ms: 220,
    }),
  },
  {
    key: "f22",
    code: "R36-F22",
    label: "R11 CRDT Multiplayer Co-Editing & Presence",
    endpoint:
      "/api/v2/website_builder/r11-crdt-multiplayer-co-editing-presence",
    defaultPayload: () => ({
      docId: "doc_landing_hero",
      roomName: "Landing Hero Canvas",
      initialState: { heading: "Welcome" },
      maxEditors: 25,
      presenceTtlMs: 30000,
    }),
  },
  {
    key: "f23",
    code: "R36-F23",
    label: "R37 Embedded Analytics & Executive Dashboards",
    endpoint:
      "/api/v2/website_builder/r37-embedded-analytics-executive-dashboards",
    defaultPayload: () => ({
      dashboardId: "exec_overview",
      title: "Executive Weekly Digest",
      cronExpression: "0 9 * * 1",
      timezone: "UTC",
      rlsFilters: { region: "global" },
      widgets: [{ id: "w1", metric: "mrr", aggregation: "sum" }],
      ttlSeconds: 600,
    }),
  },
  {
    key: "f24",
    code: "R36-F24",
    label: "R01 Deterministic PDF & Branded Report Export",
    endpoint:
      "/api/v2/website_builder/r01-deterministic-pdf-branded-report-export",
    defaultPayload: () => ({
      title: "Quarterly Architecture Report",
      brandName: "Atelier",
      primaryColorHex: "#0f172a",
      deterministic: true,
      sections: [
        { heading: "Summary", body: "Deterministic PDF export verified." },
      ],
    }),
  },
  {
    key: "f25",
    code: "R36-F25",
    label: "R16 Feature Flags & Controlled Rollout SDK",
    endpoint:
      "/api/v2/website_builder/r16-feature-flags-controlled-rollout-sdk",
    defaultPayload: () => ({
      flagKey: "visual-editor-v2",
      description: "Controlled rollout of visual editor v2",
      killSwitch: false,
      defaultVariant: "control",
      variants: [
        { name: "control", weightBps: 5000 },
        { name: "treatment", weightBps: 5000 },
      ],
      targetingRules: [],
    }),
  },
  {
    key: "f26",
    code: "R36-F26",
    label: "R25 Branded Email Edge & Inbound Reply Pipe",
    endpoint:
      "/api/v2/website_builder/r25-branded-email-edge-inbound-reply-pipe",
    defaultPayload: () => ({
      domain: "atelier.example.com",
      fromAddress: "noreply@atelier.example.com",
      replyToDomain: "reply.atelier.example.com",
    }),
  },
  {
    key: "f27",
    code: "R36-F27",
    label: "SSO (SAML/OIDC), SCIM & Immutable Audit Log",
    endpoint: "/api/v2/website_builder/sso-saml-oidc-scim-immutable-audit-log",
    defaultPayload: () => ({
      providerType: "oidc",
      issuerUrl: "https://idp.atelier.example.com",
      audience: "atelier-prod",
      groupRoleMap: { eng: "admin", viewer: "viewer" },
    }),
  },
  {
    key: "f28",
    code: "R36-F28",
    label: "R42 LightRAG Multi-Hop Context Enrichment",
    endpoint:
      "/api/v2/website_builder/r42-lightrag-multi-hop-context-enrichment",
    defaultPayload: () => ({
      entityName: "LandingPage",
      entityType: "component",
      summary: "Primary SaaS landing page root component",
      tags: ["ui", "hero"],
    }),
  },
  {
    key: "f29",
    code: "R36-F29",
    label: "R02 Multilingual TTS & R10 Voice Command Mode",
    endpoint:
      "/api/v2/website_builder/r02-multilingual-tts-r10-voice-command-mode",
    defaultPayload: () => ({
      language: "en-US",
      voiceId: "aria-neural",
      codec: "pcm16",
      sampleRate: 24000,
    }),
  },
  {
    key: "f30",
    code: "R36-F30",
    label: "R34 Neural OCR & R43 Attachment Ingestion",
    endpoint: "/api/v2/website_builder/r34-neural-ocr-r43-attachment-ingestion",
    defaultPayload: () => ({
      fileName: "invoice-q4.pdf",
      mimeType: "application/pdf",
      minConfidenceBps: 8500,
    }),
  },
  {
    key: "f31",
    code: "R36-F31",
    label: "Air-Gapped Sovereign Docker/Helm Bundle",
    endpoint: "/api/v2/website_builder/air-gapped-sovereign-docker-helm-bundle",
    defaultPayload: () => ({
      releaseName: "atelier-prod",
      chartVersion: "1.0.0",
      registryMirror: "registry.internal.local:5000",
      airGapped: true,
      replicas: 2,
      images: [
        {
          name: "website-builder/api",
          tag: "1.0.0",
          digestSha256: `sha256:${"a".repeat(64)}`,
        },
      ],
    }),
  },
  {
    key: "f32",
    code: "R36-F32",
    label: "Sandboxed Plugin & Marketplace Hook Runtime",
    endpoint:
      "/api/v2/website_builder/sandboxed-plugin-marketplace-hook-runtime",
    defaultPayload: () => ({
      pluginSlug: "seo-meta-injector",
      version: "1.0.0",
      capabilities: ["dom:read", "hooks:before_build"],
      codeSource: "function hook(ctx) { return { ok: true, slug: ctx.slug }; }",
      maxExecMs: 20,
    }),
  },
  {
    key: "f33",
    code: "R36-F33",
    label: "Full i18n, RTL & Regional Compliance Pack",
    endpoint: "/api/v2/website_builder/full-i18n-rtl-regional-compliance-pack",
    defaultPayload: () => ({
      bundleName: "global-core",
      defaultLocale: "en-US",
      supportedLocales: ["en-US", "ar-SA", "hi-IN"],
      complianceRegion: "GLOBAL",
    }),
  },
  {
    key: "f34",
    code: "R36-F34",
    label: "Offline-First Responsive PWA & Push Alerts",
    endpoint:
      "/api/v2/website_builder/offline-first-responsive-pwa-push-alerts",
    defaultPayload: () => ({
      deviceId: "device-web-001",
      appName: "Atelier Studio",
      startUrl: "/",
      themeColor: "#0f172a",
      cacheStrategy: "stale-while-revalidate",
    }),
  },
  {
    key: "f35",
    code: "R36-F35",
    label: "Self-Optimizing Autonomous Domain Agent v2",
    endpoint:
      "/api/v2/website_builder/self-optimizing-autonomous-domain-agent-v2",
    defaultPayload: () => ({
      goal: "Optimize LCP below 1.2s on landing hero",
      domain: "performance",
      maxSteps: 6,
      budgetTokenLimit: 8000,
      policyMode: "bounded-react",
    }),
  },
  {
    key: "f36",
    code: "R36-F36",
    label: "Active-Active Multi-Region Geo-Replication",
    endpoint:
      "/api/v2/website_builder/active-active-multi-region-geo-replication",
    defaultPayload: () => ({
      shardKey: "proj-global",
      homeRegion: "us-east-1",
      replicaRegions: ["eu-central-1", "ap-south-1"],
      replicationMode: "active-active",
      targetTtfbMs: 80,
    }),
  },
  {
    key: "f37",
    code: "R36-F37",
    label: "Cross-Org Federated Sharing & Data Marketplace",
    endpoint:
      "/api/v2/website_builder/cross-org-federated-sharing-data-marketplace",
    defaultPayload: () => ({
      peerOrgId: "org_partner_01",
      peerEndpoint: "https://partner.example.com/federation",
      sharedCapabilities: ["dataset:read", "component:pull"],
      dataResidency: "global",
    }),
  },
  {
    key: "f38",
    code: "R36-F38",
    label: "Standalone Web Application",
    endpoint: "/api/v2/website_builder/standalone-web-application",
    defaultPayload: () => ({
      userId: "user_founder_01",
      activeRoute: "/projects",
      theme: "system",
      commandPaletteEnabled: true,
      onboardingStep: 1,
    }),
  },
  {
    key: "f39",
    code: "R36-F39",
    label: "Standalone Desktop Application",
    endpoint: "/api/v2/website_builder/standalone-desktop-application",
    defaultPayload: () => ({
      deviceId: "desktop-mac-001",
      osPlatform: "macos",
      airGappedMode: false,
      localSeq: 0,
      keychainBackend: "keychain",
    }),
  },
  {
    key: "f40",
    code: "R36-F40",
    label: "Final Platform Integration (P5 Atelier)",
    endpoint: "/api/v2/website_builder/final-platform-integration",
    defaultPayload: () => ({
      platformId: "P5-atelier-creative-studio",
      participatingRepos: ["R05", "R09", "R17", "R23", "R30", "R36"],
      standaloneGuarantee: true,
    }),
  },
  {
    key: "f41",
    code: "R36-F41",
    label: "Local-First Zero-Token-Tax Workspace Engine",
    endpoint:
      "/api/v2/website_builder/local-first-zero-token-tax-workspace-engine",
    defaultPayload: () => ({
      name: "Local Sovereign App",
      rootPath: "/projects/local-sovereign-app",
      provider: "local-ollama",
      zeroEgressEnforced: true,
      grantedScopes: ["read-write"],
    }),
  },
  {
    key: "f42",
    code: "R36-F42",
    label: "Hybrid WebContainers + Local Docker Sandbox",
    endpoint:
      "/api/v2/website_builder/hybrid-webcontainers-local-docker-sandbox-runner",
    defaultPayload: () => ({
      name: "Hybrid Sandbox",
      runtime: "docker",
      networkPolicy: "isolated",
    }),
  },
  {
    key: "f43",
    code: "R36-F43",
    label: "Offline-Capable Local Open-Weight App-Gen",
    endpoint:
      "/api/v2/website_builder/offline-capable-local-open-weight-app-gen-mode",
    defaultPayload: () => ({
      name: "Air-Gapped Qwen-Coder",
      backend: "ollama",
      modelId: "qwen2.5-coder:7b",
      allowNetworkEgress: false,
    }),
  },
  {
    key: "f44",
    code: "R36-F44",
    label: "Context-Budget & Token Cost Predictor",
    endpoint:
      "/api/v2/website_builder/zero-overhead-context-budget-token-cost-predictor",
    defaultPayload: () => ({
      name: "Sprint Token Budget",
      maxTokens: 100000,
      maxCostUsd: 5.0,
      modelId: "claude-sonnet-4",
      alertThresholdPct: 80,
    }),
  },
  {
    key: "f45",
    code: "R36-F45",
    label: "Tree-sitter Surgical AST Patcher",
    endpoint:
      "/api/v2/website_builder/tree-sitter-surgical-ast-search-and-replace-patcher",
    defaultPayload: () => ({
      name: "TS AST Patcher",
      language: "typescript",
      fuzzyMatchEnabled: true,
    }),
  },
  {
    key: "f46",
    code: "R36-F46",
    label: "Smart Repo-Map & Import-Graph Pruner",
    endpoint:
      "/api/v2/website_builder/smart-repo-map-import-graph-context-pruner",
    defaultPayload: () => ({
      name: "Monorepo Context Map",
      maxTokenBudget: 16000,
    }),
  },
  {
    key: "f47",
    code: "R36-F47",
    label: "Git-Backed Checkpoint Time-Travel",
    endpoint:
      "/api/v2/website_builder/instant-git-backed-checkpoint-time-travel-scrubbing",
    defaultPayload: () => ({
      name: "App Shadow Timeline",
      repoRoot: "/workspace",
    }),
  },
  {
    key: "f48",
    code: "R36-F48",
    label: "Speculative Multi-Model UI Racing",
    endpoint:
      "/api/v2/website_builder/parallel-multi-model-speculative-ui-variant-racing",
    defaultPayload: () => ({
      name: "3-Model UI Racer",
      smallModelDraftMode: true,
    }),
  },
  {
    key: "f49",
    code: "R36-F49",
    label: "PGlite Schema Designer & Migrator",
    endpoint:
      "/api/v2/website_builder/embedded-pglite-postgres-schema-designer-auto-migrator",
    defaultPayload: () => ({
      name: "Local PGlite Schema",
      blockDestructiveDrops: true,
    }),
  },
  {
    key: "f50",
    code: "R36-F50",
    label: "Auth, RBAC & Stripe Scaffold Pack",
    endpoint:
      "/api/v2/website_builder/one-click-auth-rbac-stripe-billing-scaffold-pack",
    defaultPayload: () => ({
      name: "SaaS Auth + Stripe Pack",
      authProvider: "better-auth",
    }),
  },
  {
    key: "f51",
    code: "R36-F51",
    label: "Live API, Webhook & Edge Debugger",
    endpoint:
      "/api/v2/website_builder/live-api-route-webhook-edge-worker-debugger-pane",
    defaultPayload: () => ({
      name: "Checkout Edge Debugger",
      ringBufferCapacity: 250,
      sloInspectMs: 50,
    }),
  },
  {
    key: "f52",
    code: "R36-F52",
    label: "Typed Env-Secret Vault & Sync Guard",
    endpoint:
      "/api/v2/website_builder/typed-environment-secret-vault-env-sync-guard",
    defaultPayload: () => ({
      name: "Prod Env Vault",
      requiredEnvKeys: ["DATABASE_URL", "STRIPE_SECRET_KEY"],
      blockOnLeakedSecrets: true,
    }),
  },
  {
    key: "f53",
    code: "R36-F53",
    label: "Zero-Config MCP & API Connector Wizard",
    endpoint:
      "/api/v2/website_builder/zero-config-mcp-tool-external-api-connector-wizard",
    defaultPayload: () => ({
      name: "Stripe MCP Wizard",
      defaultProvider: "openapi",
      autoWrapServerProxyOnCors: true,
    }),
  },
  {
    key: "f54",
    code: "R36-F54",
    label: "Bidirectional R05 Webstudio Island Bridge",
    endpoint:
      "/api/v2/website_builder/bidirectional-r05-webstudio-component-island-export-import",
    defaultPayload: () => ({
      name: "Hero Island Bridge",
      cssLayerName: "webstudio-islands",
      esmEntryBaseUrl: "https://cdn.example.com/islands",
    }),
  },
  {
    key: "f55",
    code: "R36-F55",
    label: "Click-to-Edit Visual DOM Inspector",
    endpoint:
      "/api/v2/website_builder/click-to-edit-visual-dom-inspector-token-override",
    defaultPayload: () => ({
      name: "Landing DOM Inspector",
      tailwindPrefix: "",
      enforceZeroLlmTokens: true,
    }),
  },
  {
    key: "f56",
    code: "R36-F56",
    label: "R17 Brand-Locked Asset & SVG Slot",
    endpoint:
      "/api/v2/website_builder/r17-brand-locked-asset-svg-icon-generator-slot",
    defaultPayload: () => ({
      name: "Brand Asset Slot",
      brandName: "Atelier Studio",
      paletteHex: ["#2563eb", "#0f172a", "#f8fafc"],
    }),
  },
  {
    key: "f57",
    code: "R36-F57",
    label: "Design-System Kit Lock (DTCG)",
    endpoint:
      "/api/v2/website_builder/design-system-kit-lock-shadcn-mui-custom-dtcg-tokens",
    defaultPayload: () => ({
      name: "Shadcn Org Kit Lock",
      kitPreset: "shadcn",
      minReusePct: 95,
    }),
  },
  {
    key: "f58",
    code: "R36-F58",
    label: "Continuous Build Auto-Healer",
    endpoint:
      "/api/v2/website_builder/continuous-background-typecheck-lint-build-auto-healer",
    defaultPayload: () => ({
      name: "TS & Vite Auto-Healer",
      maxAttempts: 3,
      rollbackOnLoop: true,
    }),
  },
  {
    key: "f59",
    code: "R36-F59",
    label: "Playwright E2E Console Guard",
    endpoint:
      "/api/v2/website_builder/autonomous-playwright-e2e-click-test-console-guard",
    defaultPayload: () => ({
      name: "Smoke Click & Console Guard",
      defaultMode: "changed_route_smoke",
      failOnConsoleError: true,
    }),
  },
  {
    key: "f60",
    code: "R36-F60",
    label: "WCAG & Mobile-Responsive Auditor",
    endpoint:
      "/api/v2/website_builder/visual-accessibility-wcag-mobile-responsive-auto-auditor",
    defaultPayload: () => ({
      name: "WCAG AA Mobile Auditor",
      wcagLevel: "AA",
      viewports: [375, 1440],
    }),
  },
  {
    key: "f61",
    code: "R36-F61",
    label: "Synthetic Seed Data Generator",
    endpoint:
      "/api/v2/website_builder/synthetic-seed-data-realistic-demo-state-generator",
    defaultPayload: () => ({
      name: "SaaS Demo Seed",
      domain: "saas_dashboard",
      targetTable: "demo_accounts",
      rowCountDefault: 25,
    }),
  },
  {
    key: "f62",
    code: "R36-F62",
    label: "Prompt-to-PRD Spec Planner",
    endpoint:
      "/api/v2/website_builder/prompt-to-prd-spec-planner-architecture-graph-mode",
    defaultPayload: () => ({
      name: "Architecture PRD Planner",
      allowBuildNowEscape: true,
    }),
  },
  {
    key: "f63",
    code: "R36-F63",
    label: "Multiplayer CRDT Co-Building",
    endpoint:
      "/api/v2/website_builder/r11-multiplayer-crdt-co-building-live-preview-sharing",
    defaultPayload: () => ({
      name: "Live Co-Build Session",
      workspaceId: "ws-default",
    }),
  },
  {
    key: "f64",
    code: "R36-F64",
    label: "NL Database Admin Drawer",
    endpoint:
      "/api/v2/website_builder/natural-language-database-content-admin-drawer",
    defaultPayload: () => ({
      name: "Admin Content Drawer",
      allowedTables: ["demo_accounts", "projects"],
    }),
  },
  {
    key: "f65",
    code: "R36-F65",
    label: "Ephemeral Encrypted Preview Links",
    endpoint:
      "/api/v2/website_builder/ephemeral-encrypted-preview-links-client-sign-off",
    defaultPayload: () => ({
      name: "Client Sign-Off Preview Link",
      ttlSeconds: 3600,
    }),
  },
  {
    key: "f66",
    code: "R36-F66",
    label: "One-Click GitHub PR Sync",
    endpoint:
      "/api/v2/website_builder/one-click-github-pr-sync-with-clean-commit-hygiene",
    defaultPayload: () => ({
      name: "Main PR Sync",
      repoOwner: "BarunIj",
      repoName: "website-builder",
    }),
  },
  {
    key: "f67",
    code: "R36-F67",
    label: "App-to-R11 Swarm Escalation",
    endpoint:
      "/api/v2/website_builder/interactive-app-to-r11-autonomous-swarm-escalation",
    defaultPayload: () => ({
      name: "Backend Swarm Handoff",
      targetSwarm: "r11-swarm",
    }),
  },
  {
    key: "f68",
    code: "R36-F68",
    label: "Multi-Target Sovereign Deployer",
    endpoint:
      "/api/v2/website_builder/multi-target-sovereign-deployer-cf-vercel-fly-docker",
    defaultPayload: () => ({
      name: "Edge Prod Deployer",
      targetPlatform: "cloudflare_pages",
    }),
  },
  {
    key: "f69",
    code: "R36-F69",
    label: "Custom Domain & SSL Wiring",
    endpoint:
      "/api/v2/website_builder/automated-custom-domain-ssl-edge-cache-wiring",
    defaultPayload: () => ({
      name: "App Custom Domain",
      hostname: "app.example.com",
    }),
  },
  {
    key: "f70",
    code: "R36-F70",
    label: "Docker & K8s Export Bundle",
    endpoint:
      "/api/v2/website_builder/self-hosted-docker-kubernetes-export-bundle",
    defaultPayload: () => ({
      name: "Sovereign K8s Bundle",
      appName: "website-builder-app",
    }),
  },
  {
    key: "f71",
    code: "R36-F71",
    label: "R16 Flags & R07 Telemetry Auto-Wiring",
    endpoint:
      "/api/v2/website_builder/built-in-r16-feature-flags-r07-telemetry-auto-wiring",
    defaultPayload: () => ({
      name: "Prod Flags & Telemetry",
      appId: "website-builder-app",
      sdkTarget: "both",
    }),
  },
  {
    key: "f72",
    code: "R36-F72",
    label: "R38 DLP & Generated-Code SAST Gate",
    endpoint:
      "/api/v2/website_builder/r38-dlp-prompt-filter-generated-code-sast-gate",
    defaultPayload: () => ({
      name: "OWASP Top-10 SAST Gate",
      blockOnCritical: true,
    }),
  },
  {
    key: "f73",
    code: "R36-F73",
    label: "License, Dependency & CycloneDX SBOM",
    endpoint:
      "/api/v2/website_builder/license-dependency-audit-cyclonedx-sbom-emitter",
    defaultPayload: () => ({
      name: "CycloneDX 1.5 SBOM Auditor",
      blockOnCriticalCve: true,
    }),
  },
  {
    key: "f74",
    code: "R36-F74",
    label: "R22 ReBAC Template Governance",
    endpoint:
      "/api/v2/website_builder/granular-r22-rebac-template-org-component-governance",
    defaultPayload: () => ({
      name: "Org Locked Auth Shell",
      allowedRoles: ["admin", "editor"],
      lockedRegions: [
        {
          regionId: "auth-shell",
          label: "Compliance Header",
          content: "<OrgAuthShell />",
        },
      ],
    }),
  },
  {
    key: "f75",
    code: "R36-F75",
    label: "App-Builder MCP Server (P3/P5)",
    endpoint:
      "/api/v2/website_builder/production-app-builder-mcp-server-for-p3-p5-agents",
    defaultPayload: () => ({
      name: "Agent MCP Sandbox Server",
      maxConcurrentSandboxes: 3,
    }),
  },
  {
    key: "f76",
    code: "R36-F76",
    label: "Screenshot/Figma App Clone",
    endpoint:
      "/api/v2/website_builder/screenshot-figma-to-full-stack-app-clone-engine",
    defaultPayload: () => ({
      name: "Figma Landing Clone",
      minSsimThreshold: 0.88,
      normalizeAbsoluteCssToFlexGrid: true,
    }),
  },
  {
    key: "f77",
    code: "R36-F77",
    label: "Expo Mobile Export Mode",
    endpoint:
      "/api/v2/website_builder/cross-platform-react-native-expo-mobile-export-mode",
    defaultPayload: () => ({
      name: "Expo Mobile Bundle",
      appSlug: "dyad-mobile-app",
      expoSdkVersion: "52.0.0",
    }),
  },
  {
    key: "f78",
    code: "R36-F78",
    label: "Org Pattern & Component Memory",
    endpoint:
      "/api/v2/website_builder/self-improving-org-pattern-private-component-memory",
    defaultPayload: () => ({
      name: "Org Private Pattern Memory",
      orgNamespace: "org-prod",
      currentQuarter: "2026-Q4",
    }),
  },
  {
    key: "f79",
    code: "R36-F79",
    label: "Model Research & License Audit",
    endpoint:
      "/api/v2/website_builder/open-weight-ai-model-research-licensing-audit",
    defaultPayload: () => ({
      name: "Commercial-Safe Model Registry",
      deploymentCombo: "balanced_l40s",
      blockMaasTriggers: true,
    }),
  },
  {
    key: "f80",
    code: "R36-F80",
    label: "Autonomous NL AI Execution",
    endpoint:
      "/api/v2/website_builder/autonomous-natural-language-ai-execution",
    defaultPayload: () => ({
      name: "Autonomous NL Pipeline",
      targetEnv: "staging",
      maxLlmUsdPerBuild: 1.5,
      requireHitlForProdDeploy: true,
    }),
  },
];

export interface ProdControlPlanePageProps {
  availableFeatures?: readonly Batch1FeatureKey[];
  onlyFeature?: Batch1FeatureKey;
  apiBaseUrl?: string;
  initialApiKey?: string;
  fetchImpl?: typeof fetch;
}

export function ProdControlPlanePage({
  availableFeatures,
  onlyFeature,
  apiBaseUrl = "",
  initialApiKey = "",
  fetchImpl = globalThis.fetch,
}: ProdControlPlanePageProps) {
  const [selectedFeature, setSelectedFeature] =
    React.useState<Batch1FeatureKey>(
      onlyFeature ?? availableFeatures?.[0] ?? "f01",
    );
  const [evidence, setEvidence] = React.useState("");
  const [apiKey, setApiKey] = React.useState<string>(initialApiKey);
  const [idempotencyKey, setIdempotencyKey] = React.useState<string>(
    onlyFeature === "f15" ? crypto.randomUUID() : "idem-ui-1",
  );
  const [records, setRecords] = React.useState<ProdRecordView[]>([]);
  const [loading, setLoading] = React.useState<boolean>(false);
  const [error, setError] = React.useState<string | null>(null);
  const [statusBanner, setStatusBanner] = React.useState<string | null>(null);
  const [domainActionResult, setDomainActionResult] = React.useState<
    string | null
  >(null);

  const meta =
    BATCH1_ENDPOINTS.find((e) => e.key === selectedFeature) ??
    BATCH1_ENDPOINTS[0];

  const buildHeaders = React.useCallback(
    (extra?: Record<string, string>) => {
      const h: Record<string, string> = {
        "Content-Type": "application/json",
        ...extra,
      };
      if (apiKey.trim().length > 0) {
        h["x-api-key"] = apiKey.trim();
      }
      return h;
    },
    [apiKey],
  );

  const refreshRecords = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchImpl(`${apiBaseUrl}${meta.endpoint}`, {
        method: "GET",
        headers: buildHeaders(),
      });
      const json = (await res.json()) as {
        items?: ProdRecordView[];
        error?: { message?: string };
      };
      if (!res.ok) {
        setError(json.error?.message ?? `Request failed (${res.status})`);
        setRecords([]);
        return;
      }
      setRecords(Array.isArray(json.items) ? json.items : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setLoading(false);
    }
  }, [apiBaseUrl, buildHeaders, fetchImpl, meta.endpoint]);

  const readEvidence = () => {
    const value: unknown = JSON.parse(evidence);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Enter a report object");
    return value as Record<string, unknown>;
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    setStatusBanner(null);
    try {
      const res = await fetchImpl(`${apiBaseUrl}${meta.endpoint}`, {
        method: "POST",
        headers: buildHeaders({ "Idempotency-Key": idempotencyKey }),
        body: JSON.stringify(
          selectedFeature === "f15" ? readEvidence() : meta.defaultPayload(),
        ),
      });
      const json = (await res.json()) as {
        record?: ProdRecordView;
        degraded?: boolean;
        error?: { message?: string };
      };
      if (!res.ok) {
        setError(json.error?.message ?? `Create failed (${res.status})`);
        return;
      }
      if (selectedFeature === "f15") {
        setDomainActionResult(
          JSON.stringify(json, null, selectedFeature === "f15" ? 2 : undefined),
        );
      }
      setStatusBanner(
        json.degraded
          ? `${meta.code} created in degraded fallback mode`
          : `${meta.code} created (${json.record?.id ?? "ok"})`,
      );
      await refreshRecords();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setLoading(false);
    }
  };

  const handleAdvanceVersion = async (rec: ProdRecordView) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchImpl(`${apiBaseUrl}${meta.endpoint}/${rec.id}`, {
        method: "PATCH",
        headers: buildHeaders(),
        body: JSON.stringify({ expectedVersion: rec.version }),
      });
      if (!res.ok) {
        const json = (await res.json()) as { error?: { message?: string } };
        setError(json.error?.message ?? `Update failed (${res.status})`);
        return;
      }
      setStatusBanner(`Updated ${rec.id} to version ${rec.version + 1}`);
      await refreshRecords();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setLoading(false);
    }
  };

  const handleDelete = async (rec: ProdRecordView) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchImpl(`${apiBaseUrl}${meta.endpoint}/${rec.id}`, {
        method: "DELETE",
        headers: buildHeaders(
          selectedFeature === "f15"
            ? { "If-Match": '"' + rec.version + '"' }
            : undefined,
        ),
      });
      if (!res.ok) {
        const json = (await res.json()) as { error?: { message?: string } };
        setError(json.error?.message ?? `Delete failed (${res.status})`);
        return;
      }
      setDomainActionResult(null);
      setStatusBanner(`Deleted ${rec.id}`);
      await refreshRecords();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setLoading(false);
    }
  };

  const runDomainAction = async (
    label: string,
    pathSuffix: string,
    payload: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchImpl(
        `${apiBaseUrl}${meta.endpoint}${pathSuffix}`,
        {
          method: "POST",
          headers: buildHeaders(extraHeaders),
          body: JSON.stringify(payload),
        },
      );
      const json = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setError(json.error?.message ?? `${label} failed (${res.status})`);
        return;
      }
      setDomainActionResult(
        JSON.stringify(json, null, selectedFeature === "f15" ? 2 : undefined),
      );
      setStatusBanner(`${meta.code}: ${label} succeeded`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setLoading(false);
    }
  };

  return (
    <section
      aria-label="Production Control Plane"
      className="p-6 space-y-6 max-w-5xl mx-auto"
    >
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold">
          {onlyFeature === "f15"
            ? "Contract and load reports"
            : "Website Builder Production Control Plane (R36-F01–F80)"}
        </h1>
        <p className="text-sm text-muted-foreground">
          {onlyFeature === "f15"
            ? "Review recorded checks for your workspace. Import only measurements from a trusted test run."
            : "Authenticated CRUD operations backed by Drizzle SQLite and fail-closed RBAC."}
        </p>
      </header>

      <div className="flex flex-wrap gap-2" role="tablist">
        {BATCH1_ENDPOINTS.filter(
          (item) =>
            (!onlyFeature || item.key === onlyFeature) &&
            (!availableFeatures || availableFeatures.includes(item.key)),
        ).map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            disabled={loading}
            aria-selected={selectedFeature === item.key}
            onClick={() => {
              setSelectedFeature(item.key);
              if (item.key === "f15") setIdempotencyKey(crypto.randomUUID());
              setRecords([]);
              setError(null);
              setStatusBanner(null);
              setEvidence("");
              setDomainActionResult(null);
            }}
            className="px-3 py-1.5 rounded border text-sm"
          >
            {item.code}: {item.label}
          </button>
        ))}
      </div>

      {availableFeatures && selectedFeature !== "f15" ? (
        <FeaturePanel
          key={selectedFeature}
          feature={meta}
          base={apiBaseUrl}
          send={fetchImpl}
          initialKey={initialApiKey}
        />
      ) : (
        <>
          <form onSubmit={handleCreate} className="grid gap-3 md:grid-cols-3">
            <label className="flex flex-col text-sm gap-1">
              <span>API Key</span>
              <input
                type="password"
                value={apiKey}
                autoComplete="off"
                disabled={loading}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  setError(null);
                  setStatusBanner(null);
                  setRecords([]);
                  setDomainActionResult(null);
                  setEvidence("");
                }}
                placeholder="wb_live_..."
                className="border rounded px-2 py-1"
              />
            </label>
            <label className="flex flex-col text-sm gap-1">
              <span>Idempotency Key</span>
              <input
                type="text"
                value={idempotencyKey}
                onChange={(e) => setIdempotencyKey(e.target.value)}
                className="border rounded px-2 py-1"
              />
            </label>
            {selectedFeature === "f15" && (
              <label className="md:col-span-3">
                <span>Report JSON</span>
                <textarea
                  rows={9}
                  disabled={loading}
                  value={evidence}
                  placeholder="Paste the suite name, baseline and candidate contracts, tenant probes, load samples and duration."
                  onChange={(event) => setEvidence(event.target.value)}
                />
              </label>
            )}
            <div className="flex items-end gap-2 flex-wrap">
              <button
                type="submit"
                disabled={loading}
                className="px-4 py-1.5 rounded border font-medium"
              >
                {loading ? "Working..." : `Create ${meta.code}`}
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={() => void refreshRecords()}
                className="px-3 py-1.5 rounded border"
              >
                Refresh
              </button>
              {selectedFeature === "f07" && (
                <button
                  type="button"
                  disabled={loading}
                  onClick={() =>
                    void runDomainAction(
                      "Process Durable Queue",
                      "/queue/process",
                      { limit: 10 },
                    )
                  }
                  className="px-3 py-1.5 rounded border text-sm"
                >
                  Process Durable Queue
                </button>
              )}
              {selectedFeature === "f09" && (
                <button
                  type="button"
                  disabled={loading}
                  onClick={() =>
                    void runDomainAction(
                      "Replay Transactional Outbox",
                      "/outbox/replay",
                      { limit: 25 },
                    )
                  }
                  className="px-3 py-1.5 rounded border text-sm"
                >
                  Replay Transactional Outbox
                </button>
              )}
              {selectedFeature === "f10" && (
                <button
                  type="button"
                  disabled={loading}
                  onClick={() =>
                    void runDomainAction(
                      "Test OpenAI Router",
                      "/v1/chat/completions",
                      meta.defaultPayload(),
                      { "Idempotency-Key": `${idempotencyKey}-openai` },
                    )
                  }
                  className="px-3 py-1.5 rounded border text-sm"
                >
                  Test OpenAI Router
                </button>
              )}
              {selectedFeature === "f11" && (
                <button
                  type="button"
                  disabled={loading}
                  onClick={() =>
                    void runDomainAction("Sample Telemetry", "/sample", {
                      p95ThresholdMs: 250,
                      costAnomalyThresholdUsd: 0.25,
                      headSampleRate: 0.1,
                      spans: [
                        {
                          traceId: "trace-ui-sample-1",
                          spanId: "sp-1",
                          operation: "POST /deploy",
                          statusCode: 500,
                          latencyMs: 300,
                          costUsd: 0.02,
                          error: true,
                        },
                      ],
                    })
                  }
                  className="px-3 py-1.5 rounded border text-sm"
                >
                  Sample Telemetry
                </button>
              )}
              {selectedFeature === "f13" && (
                <button
                  type="button"
                  disabled={loading}
                  onClick={() =>
                    void runDomainAction(
                      "Poll Workflow Outbox",
                      "/outbox/poll",
                      {
                        limit: 25,
                      },
                    )
                  }
                  className="px-3 py-1.5 rounded border text-sm"
                >
                  Poll Workflow Outbox
                </button>
              )}
              {selectedFeature === "f14" && (
                <button
                  type="button"
                  disabled={loading}
                  onClick={() =>
                    void runDomainAction("Hybrid Search", "/search", {
                      query: "Cloudflare edge deployment",
                      topK: 5,
                    })
                  }
                  className="px-3 py-1.5 rounded border text-sm"
                >
                  Hybrid Search
                </button>
              )}
              {selectedFeature === "f15" && (
                <>
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => {
                      try {
                        const { baselineContract, candidateContract } =
                          readEvidence();
                        void runDomainAction(
                          "Check Schema Drift",
                          "/schema-drift",
                          { baselineContract, candidateContract },
                        );
                      } catch {
                        setError("Enter a valid JSON report first.");
                      }
                    }}
                  >
                    Check Schema Drift
                  </button>
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => {
                      setEvidence("");
                      setIdempotencyKey(crypto.randomUUID());
                      setDomainActionResult(null);
                      setStatusBanner(null);
                      setError(null);
                    }}
                  >
                    New report
                  </button>
                </>
              )}
            </div>
          </form>

          {error && (
            <div
              role="alert"
              className="p-3 rounded border text-red-700 text-sm"
            >
              {error}
            </div>
          )}

          {statusBanner && (
            <div
              role="status"
              className="p-3 rounded border text-green-700 text-sm"
            >
              {statusBanner}
            </div>
          )}

          {domainActionResult && (
            <pre
              data-testid="domain-action-result"
              className="p-3 rounded border text-xs font-mono overflow-x-auto"
            >
              {domainActionResult}
            </pre>
          )}

          {loading && records.length === 0 ? (
            <p className="text-sm">Loading {meta.code} records...</p>
          ) : records.length === 0 ? (
            <p className="text-sm">
              No active {meta.code} records yet. Create one above to begin.
            </p>
          ) : (
            <ul className="space-y-2">
              {records.map((rec) => (
                <li
                  key={rec.id}
                  className="p-3 rounded border flex items-center justify-between gap-4"
                >
                  <div className="text-sm">
                    <div className="font-mono font-medium">{rec.id}</div>
                    <div>
                      Status: <strong>{rec.status}</strong> | Version:{" "}
                      <strong>v{rec.version}</strong>
                    </div>
                  </div>
                  <div className="flex gap-2">
                    {selectedFeature === "f06" && (
                      <button
                        type="button"
                        onClick={() =>
                          void runDomainAction(
                            "Rollback",
                            `/${rec.id}/rollback`,
                            {
                              expectedVersion: rec.version,
                              rollbackToSha: "d99b775",
                              reason: "UI rollback",
                            },
                          )
                        }
                        className="px-2 py-1 rounded border text-xs"
                      >
                        Rollback
                      </button>
                    )}
                    {selectedFeature === "f08" && (
                      <button
                        type="button"
                        onClick={() =>
                          void runDomainAction(
                            "Run Isolate",
                            `/${rec.id}/execute`,
                            {
                              props: { title: "Preview" },
                              targetAbi: "v2",
                            },
                          )
                        }
                        className="px-2 py-1 rounded border text-xs"
                      >
                        Run Isolate
                      </button>
                    )}
                    {selectedFeature === "f12" && (
                      <button
                        type="button"
                        onClick={() =>
                          void runDomainAction(
                            "Approve MCP",
                            `/${rec.id}/approve`,
                            {
                              expectedVersion: rec.version,
                              decision: "approve",
                              reason: "UI approval",
                            },
                          )
                        }
                        className="px-2 py-1 rounded border text-xs"
                      >
                        Approve MCP
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => void handleAdvanceVersion(rec)}
                      className="px-2 py-1 rounded border text-xs"
                    >
                      Update
                    </button>
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => void handleDelete(rec)}
                      className="px-2 py-1 rounded border text-xs"
                    >
                      Delete
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

export default ProdControlPlanePage;

function Selection({
  refresh,
  watchUrl,
  apiKey,
  item,
  disabled,
  onChange,
}: {
  item: { payload: unknown; version: number; id: string };
  refresh: () => void;
  watchUrl: string;
  apiKey: string;
  disabled: boolean;
  onChange: (action: Record<string, unknown>) => void;
}) {
  const { document, vectorClock } = item.payload as {
    document: {
      digest: string;
      props: Record<string, string>;
      node: string;
      source: string;
    };
    vectorClock: Record<string, number>;
  };
  const [active, select] = React.useState(false);
  const [title, setTitle] = React.useState("");
  const [live, setLive] = React.useState(false);
  const [latest, setLatest] = React.useState(0);
  React.useEffect(() => {
    if (!apiKey || typeof WebSocket === "undefined") return;
    const url = new URL(watchUrl, window.location.href);
    if (
      url.origin !== window.location.origin ||
      !["http:", "https:"].includes(url.protocol)
    )
      return;
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    let disposed = false,
      attempts = 0,
      socket: WebSocket,
      retry: number | undefined;
    const connect = () => {
      socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      socket.onopen = () => {
        if (!disposed) socket.send(new TextEncoder().encode(apiKey));
      };
      socket.onmessage = ({ data }) => {
        if (disposed) return;
        try {
          const hint = JSON.parse(new TextDecoder().decode(data));
          if (hint.id !== item.id || !Number.isSafeInteger(hint.version))
            return socket.close();
          setLive(true);
          setLatest((n) => Math.max(n, hint.version));
        } catch {
          socket.close();
        }
      };
      socket.onclose = ({ code }) => {
        if (disposed) return;
        setLive(false);
        if (code !== 1008 && attempts < 3)
          retry = window.setTimeout(connect, 250 * 2 ** attempts++);
      };
    };
    connect();
    return () => {
      disposed = true;
      window.clearTimeout(retry);
      socket.close();
    };
  }, [watchUrl, apiKey, item.id]);
  if (!document) return null;
  return (
    <section aria-label="Component preview">
      <span role="status">
        {live ? "Live updates connected" : "Refresh to check for updates"}
      </span>
      {latest > item.version && (
        <button
          disabled={disabled}
          onClick={() => {
            select(false);
            refresh();
          }}
        >
          Load newer revision
        </button>
      )}
      <button
        disabled={disabled}
        onClick={() => {
          select(true);
          setTitle(document.props.title ?? "");
        }}
      >
        Select {document.node} · {document.props.title}
      </button>
      {active && (
        <>
          <label>
            Component title
            <input value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <button
            disabled={disabled}
            onClick={() =>
              onChange({
                digest: document.digest,
                vectorClock,
                operations: [
                  {
                    prop: "title",
                    nextValue: title,
                    previousValue: document.props.title,
                  },
                ],
              })
            }
          >
            Apply edit
          </button>
        </>
      )}
      <button
        disabled={disabled}
        onClick={() =>
          onChange({ digest: document.digest, vectorClock, undo: true })
        }
      >
        Undo edit
      </button>
      <pre>{document.source}</pre>
    </section>
  );
}
