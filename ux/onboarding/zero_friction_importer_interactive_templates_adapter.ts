import { createHash } from "node:crypto";
import {
  F19_CONTRACT,
  type HydratedImportPreview,
  type ImportSourceType,
  type OnboardingStage,
  type StarterTemplateSpec,
} from "./zero_friction_importer_interactive_templates_schema";

export { F19_CONTRACT };

export const LCP_SLA_BUDGET_MS = 1200;

export class OnboardingTransitionError extends Error {
  public readonly code = "INVALID_STAGE_TRANSITION" as const;
  public readonly currentStage: OnboardingStage;
  public readonly nextStage: OnboardingStage;

  constructor(
    currentStage: OnboardingStage,
    nextStage: OnboardingStage,
    message?: string,
  ) {
    super(
      message ??
        `Invalid onboarding stage transition from "${currentStage}" to "${nextStage}".`,
    );
    this.name = "OnboardingTransitionError";
    this.currentStage = currentStage;
    this.nextStage = nextStage;
  }
}

export const STARTER_TEMPLATES: Record<string, StarterTemplateSpec> = {
  "saas-landing-v1": {
    id: "saas-landing-v1",
    name: "SaaS Landing Pro",
    category: "marketing",
    defaultRoutes: ["/", "/pricing", "/docs", "/changelog"],
    defaultComponents: [
      "HeroSection",
      "FeatureGrid",
      "PricingTable",
      "CtaBanner",
      "Footer",
    ],
    baseLcpBudgetMs: 620,
    defaultBrandTokens: {
      "--color-primary": "#2563EB",
      "--color-surface": "#FFFFFF",
      "--font-sans": "Inter, system-ui, sans-serif",
    },
  },
  "ai-dashboard-v1": {
    id: "ai-dashboard-v1",
    name: "AI Analytics Dashboard",
    category: "application",
    defaultRoutes: ["/", "/models", "/runs", "/settings"],
    defaultComponents: [
      "SidebarNav",
      "MetricCard",
      "PromptStreamPanel",
      "RunHistoryTable",
    ],
    baseLcpBudgetMs: 740,
    defaultBrandTokens: {
      "--color-primary": "#7C3AED",
      "--color-surface": "#0F172A",
      "--font-sans": "Inter, system-ui, sans-serif",
    },
  },
  "ecommerce-store-v1": {
    id: "ecommerce-store-v1",
    name: "Modern E-Commerce Storefront",
    category: "commerce",
    defaultRoutes: ["/", "/catalog", "/product/[slug]", "/cart", "/checkout"],
    defaultComponents: [
      "StoreHeader",
      "ProductCarousel",
      "FilterSidebar",
      "CartDrawer",
    ],
    baseLcpBudgetMs: 810,
    defaultBrandTokens: {
      "--color-primary": "#059669",
      "--color-surface": "#FAFAFA",
      "--font-sans": "Plus Jakarta Sans, system-ui, sans-serif",
    },
  },
  "docs-portal-v1": {
    id: "docs-portal-v1",
    name: "Developer Docs Portal",
    category: "documentation",
    defaultRoutes: ["/", "/getting-started", "/api-reference", "/guides"],
    defaultComponents: [
      "DocsSidebar",
      "SearchModal",
      "MarkdownArticle",
      "CodeBlock",
    ],
    baseLcpBudgetMs: 480,
    defaultBrandTokens: {
      "--color-primary": "#0EA5E9",
      "--color-surface": "#FFFFFF",
      "--font-sans": "Inter, system-ui, sans-serif",
    },
  },
};

const VALID_STAGE_TRANSITIONS: Record<OnboardingStage, OnboardingStage[]> = {
  welcome: ["imported", "degraded_fallback"],
  imported: ["configured", "degraded_fallback"],
  configured: ["launched", "degraded_fallback"],
  launched: ["degraded_fallback"],
  degraded_fallback: ["imported", "configured"],
};

export function assertValidStageTransition(
  current: OnboardingStage,
  next: OnboardingStage,
): void {
  if (current === next) {
    return;
  }
  const allowed = VALID_STAGE_TRANSITIONS[current] ?? [];
  if (!allowed.includes(next)) {
    throw new OnboardingTransitionError(current, next);
  }
}

export interface SanitizeHtmlResult {
  sanitized: string;
  removedCount: number;
  removedVectors: string[];
}

export function sanitizeImportedHtml(raw: string): SanitizeHtmlResult {
  const removedVectors: string[] = [];
  let removedCount = 0;

  let output = raw;

  output = output.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, () => {
    removedCount += 1;
    if (!removedVectors.includes("script_tag")) {
      removedVectors.push("script_tag");
    }
    return "";
  });

  output = output.replace(/<script\b[^>]*\/?>/gi, () => {
    removedCount += 1;
    if (!removedVectors.includes("script_tag")) {
      removedVectors.push("script_tag");
    }
    return "";
  });

  output = output.replace(
    /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
    () => {
      removedCount += 1;
      if (!removedVectors.includes("inline_event_handler")) {
        removedVectors.push("inline_event_handler");
      }
      return "";
    },
  );

  output = output.replace(
    /\s+(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi,
    (_m, attr: string) => {
      removedCount += 1;
      if (!removedVectors.includes("javascript_uri")) {
        removedVectors.push("javascript_uri");
      }
      return ` ${attr}="#"`;
    },
  );

  return { sanitized: output.trim(), removedCount, removedVectors };
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const val of values) {
    const trimmed = val.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function extractStringArray(
  obj: Record<string, unknown>,
  key: string,
): string[] {
  const raw = obj[key];
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      out.push(item);
    } else if (
      item &&
      typeof item === "object" &&
      "name" in item &&
      typeof item.name === "string"
    ) {
      out.push(item.name);
    } else if (
      item &&
      typeof item === "object" &&
      "path" in item &&
      typeof item.path === "string"
    ) {
      out.push(item.path);
    }
  }
  return out;
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export interface ParseAndHydrateInput {
  sourceType: ImportSourceType;
  templateId: string;
  rawManifest: string;
  brandTokens?: Record<string, string>;
}

export function parseAndHydrateImport(
  input: ParseAndHydrateInput,
): HydratedImportPreview {
  const template =
    STARTER_TEMPLATES[input.templateId] ?? STARTER_TEMPLATES["saas-landing-v1"];

  const pages: string[] = [];
  const routes: string[] = [];
  const components: string[] = [];
  let rawHtmlCandidate = "";

  const parsedJson = parseJsonObjectSafe(input.rawManifest);

  if (
    input.sourceType === "html_bundle" ||
    (!parsedJson && input.rawManifest.includes("<"))
  ) {
    rawHtmlCandidate = input.rawManifest;
    const titleMatches = Array.from(
      input.rawManifest.matchAll(/<title[^>]*>([^<]+)<\/title>/gi),
    );
    for (const m of titleMatches) {
      pages.push(m[1]);
    }
    const hrefMatches = Array.from(
      input.rawManifest.matchAll(/href\s*=\s*["'](\/[a-zA-Z0-9_/-]*)["']/gi),
    );
    for (const m of hrefMatches) {
      routes.push(m[1]);
    }
    const dataComponentMatches = Array.from(
      input.rawManifest.matchAll(/data-component\s*=\s*["']([^"']+)["']/gi),
    );
    for (const m of dataComponentMatches) {
      components.push(m[1]);
    }
    const tagMatches = Array.from(
      input.rawManifest.matchAll(
        /<(header|nav|main|section|article|footer)\b/gi,
      ),
    );
    for (const m of tagMatches) {
      components.push(
        m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase(),
      );
    }
  } else if (parsedJson) {
    pages.push(...extractStringArray(parsedJson, "pages"));
    routes.push(...extractStringArray(parsedJson, "routes"));
    components.push(...extractStringArray(parsedJson, "components"));

    if (input.sourceType === "figma_json") {
      const frames = extractStringArray(parsedJson, "frames");
      const nodes = extractStringArray(parsedJson, "nodes");
      const children = extractStringArray(parsedJson, "children");
      pages.push(...frames);
      components.push(...nodes, ...children);
      if (parsedJson.document && typeof parsedJson.document === "object") {
        const doc = parsedJson.document as Record<string, unknown>;
        pages.push(...extractStringArray(doc, "children"));
      }
    }

    if (input.sourceType === "github_repo") {
      const files = extractStringArray(parsedJson, "files");
      for (const file of files) {
        if (/pages?\/|app\//i.test(file)) {
          pages.push(file);
          const normalized = file
            .replace(/^.*(?:pages|app)/i, "")
            .replace(/\.(tsx|ts|jsx|js|html|md)$/i, "")
            .replace(/\/index$/i, "");
          routes.push(
            normalized.startsWith("/") ? normalized : `/${normalized}`,
          );
        }
        if (/components?\//i.test(file)) {
          const base = file.split("/").pop() ?? file;
          components.push(base.replace(/\.(tsx|ts|jsx|js)$/i, ""));
        }
      }
      if (
        parsedJson.dependencies &&
        typeof parsedJson.dependencies === "object"
      ) {
        const deps = Object.keys(
          parsedJson.dependencies as Record<string, unknown>,
        );
        if (deps.length > 0) {
          components.push(`DepsBundle(${deps.length})`);
        }
      }
    }

    if (typeof parsedJson.html === "string") {
      rawHtmlCandidate = parsedJson.html;
    } else if (typeof parsedJson.markup === "string") {
      rawHtmlCandidate = parsedJson.markup;
    }
  }

  const sanitizedResult = rawHtmlCandidate
    ? sanitizeImportedHtml(rawHtmlCandidate)
    : sanitizeImportedHtml(
        input.sourceType === "starter_template"
          ? `<main data-template="${template.id}"></main>`
          : "",
      );

  const detectedRoutes = uniqueStrings([...template.defaultRoutes, ...routes]);
  const detectedPages = uniqueStrings([
    ...pages,
    ...detectedRoutes.map((r) => (r === "/" ? "Home" : r.replace(/^\//, ""))),
  ]);
  const detectedComponents = uniqueStrings([
    ...template.defaultComponents,
    ...components,
  ]);

  const mergedTokens: Record<string, string> = {
    ...template.defaultBrandTokens,
    ...input.brandTokens,
  };

  // Deterministic LCP budget estimate: base template budget + incremental cost for detected elements.
  const estimatedLcpMs = Math.min(
    2500,
    template.baseLcpBudgetMs +
      detectedComponents.length * 18 +
      detectedRoutes.length * 12 +
      Math.floor(input.rawManifest.length / 1024) * 6,
  );

  const digestInput = JSON.stringify({
    contract: F19_CONTRACT,
    sourceType: input.sourceType,
    templateId: template.id,
    detectedPages,
    detectedRoutes,
    detectedComponents,
    sanitizedHtmlSnippet: sanitizedResult.sanitized.slice(0, 512),
    brandTokens: mergedTokens,
    estimatedLcpMs,
  });

  const blueprintDigestSha256 = createHash("sha256")
    .update(digestInput)
    .digest("hex");

  return {
    sourceType: input.sourceType,
    templateId: template.id,
    templateName: template.name,
    detectedPages,
    detectedRoutes,
    detectedComponents,
    sanitizedHtmlSnippet: sanitizedResult.sanitized.slice(0, 2000),
    removedXssCount: sanitizedResult.removedCount,
    removedXssVectors: sanitizedResult.removedVectors,
    brandTokens: mergedTokens,
    estimatedLcpMs,
    lcpBudgetMs: LCP_SLA_BUDGET_MS,
    lcpSlaPassed: estimatedLcpMs < LCP_SLA_BUDGET_MS,
    blueprintDigestSha256,
  };
}
