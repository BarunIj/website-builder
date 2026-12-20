import crypto from "node:crypto";
import {
  F38_CONTRACT,
  F38_FEATURE_ID,
} from "./standalone_web_application_schema";

export const STANDALONE_ROUTE_PATHS = [
  "/projects",
  "/studio/:id",
  "/studio/:id/db",
  "/studio/:id/deploy",
  "/settings",
] as const;

export type StandaloneRoutePath = (typeof STANDALONE_ROUTE_PATHS)[number];

export interface RouteManifestEntry {
  path: StandaloneRoutePath;
  title: string;
  requiresAuth: boolean;
  lazyChunk: string;
  landmarkRole: "main" | "region";
}

export interface CoreWebVitalsMetrics {
  lcpMs: number;
  cls: number;
  inpMs: number;
}

export interface CoreWebVitalsBudget {
  lcpMs: number;
  cls: number;
  inpMs: number;
  maxLcpMs: number;
  maxCls: number;
  maxInpMs: number;
  withinBudget: boolean;
  violations: string[];
}

export interface WcagAuditInput {
  contrastRatio: number;
  keyboardNavigable: boolean;
  ariaLandmarksPresent: boolean;
  focusIndicatorVisible: boolean;
  reducedMotionSupported: boolean;
}

export interface WcagAuditResult {
  standard: "WCAG 2.2 AA";
  compliant: boolean;
  violations: string[];
}

export interface StandaloneBootstrapPayload {
  featureId: string;
  contract: string;
  routes: RouteManifestEntry[];
  webVitalsBudget: CoreWebVitalsBudget;
  wcagCompliant: boolean;
  wcagAudit: WcagAuditResult;
  standaloneMode: boolean;
  degraded: boolean;
  featureFlags: Record<string, boolean>;
  sessionId?: string;
  etag: string;
  checksumSha256: string;
}

export const WEB_VITALS_THRESHOLDS = {
  maxLcpMs: 1200,
  maxCls: 0.05,
  maxInpMs: 100,
} as const;

export function generateRouteManifest(): RouteManifestEntry[] {
  return [
    {
      path: "/projects",
      title: "Projects",
      requiresAuth: true,
      lazyChunk: "routes/projects.chunk.js",
      landmarkRole: "main",
    },
    {
      path: "/studio/:id",
      title: "Studio Workspace",
      requiresAuth: true,
      lazyChunk: "routes/studio.chunk.js",
      landmarkRole: "main",
    },
    {
      path: "/studio/:id/db",
      title: "Studio Database",
      requiresAuth: true,
      lazyChunk: "routes/studio-db.chunk.js",
      landmarkRole: "region",
    },
    {
      path: "/studio/:id/deploy",
      title: "Studio Deploy",
      requiresAuth: true,
      lazyChunk: "routes/studio-deploy.chunk.js",
      landmarkRole: "region",
    },
    {
      path: "/settings",
      title: "Settings",
      requiresAuth: true,
      lazyChunk: "routes/settings.chunk.js",
      landmarkRole: "main",
    },
  ];
}

export function evaluateCoreWebVitalsBudget(
  metrics: CoreWebVitalsMetrics = { lcpMs: 920, cls: 0.02, inpMs: 64 },
): CoreWebVitalsBudget {
  const violations: string[] = [];
  if (metrics.lcpMs >= WEB_VITALS_THRESHOLDS.maxLcpMs) {
    violations.push(
      `LCP ${metrics.lcpMs}ms must be < ${WEB_VITALS_THRESHOLDS.maxLcpMs}ms`,
    );
  }
  if (metrics.cls >= WEB_VITALS_THRESHOLDS.maxCls) {
    violations.push(
      `CLS ${metrics.cls} must be < ${WEB_VITALS_THRESHOLDS.maxCls}`,
    );
  }
  if (metrics.inpMs >= WEB_VITALS_THRESHOLDS.maxInpMs) {
    violations.push(
      `INP ${metrics.inpMs}ms must be < ${WEB_VITALS_THRESHOLDS.maxInpMs}ms`,
    );
  }

  return {
    lcpMs: metrics.lcpMs,
    cls: metrics.cls,
    inpMs: metrics.inpMs,
    maxLcpMs: WEB_VITALS_THRESHOLDS.maxLcpMs,
    maxCls: WEB_VITALS_THRESHOLDS.maxCls,
    maxInpMs: WEB_VITALS_THRESHOLDS.maxInpMs,
    withinBudget: violations.length === 0,
    violations,
  };
}

export function evaluateWcag22AA(
  audit: WcagAuditInput = {
    contrastRatio: 7.0,
    keyboardNavigable: true,
    ariaLandmarksPresent: true,
    focusIndicatorVisible: true,
    reducedMotionSupported: true,
  },
): WcagAuditResult {
  const violations: string[] = [];
  if (audit.contrastRatio < 4.5) {
    violations.push(
      `Contrast ratio ${audit.contrastRatio} is below WCAG 2.2 AA minimum 4.5:1`,
    );
  }
  if (!audit.keyboardNavigable) {
    violations.push("All interactive controls must be keyboard navigable");
  }
  if (!audit.ariaLandmarksPresent) {
    violations.push("ARIA landmarks must be present on primary views");
  }
  if (!audit.focusIndicatorVisible) {
    violations.push("Visible focus indicators are required (WCAG 2.4.11)");
  }
  if (!audit.reducedMotionSupported) {
    violations.push("Reduced motion preference must be respected");
  }

  return {
    standard: "WCAG 2.2 AA",
    compliant: violations.length === 0,
    violations,
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export function computeBootstrapChecksumSha256(payload: unknown): string {
  return crypto
    .createHash("sha256")
    .update(stableStringify(payload), "utf8")
    .digest("hex");
}

export function buildStandaloneBootstrapPayload(params: {
  sessionId?: string;
  featureFlags?: Record<string, boolean>;
  degraded?: boolean;
  standaloneMode?: boolean;
  webVitalsMetrics?: CoreWebVitalsMetrics;
  wcagAudit?: WcagAuditInput;
}): StandaloneBootstrapPayload {
  const routes = generateRouteManifest();
  const webVitalsBudget = evaluateCoreWebVitalsBudget(params.webVitalsMetrics);
  const wcagAudit = evaluateWcag22AA(params.wcagAudit);
  const degraded = params.degraded ?? false;
  const standaloneMode = params.standaloneMode ?? true;
  const featureFlags = params.featureFlags ?? {};

  const digestInput = {
    featureId: F38_FEATURE_ID,
    contract: F38_CONTRACT,
    routes,
    webVitalsBudget,
    wcagCompliant: wcagAudit.compliant,
    standaloneMode,
    degraded,
    featureFlags,
    ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
  };

  const checksumSha256 = computeBootstrapChecksumSha256(digestInput);
  const etag = `"${checksumSha256.slice(0, 32)}"`;

  return {
    featureId: F38_FEATURE_ID,
    contract: F38_CONTRACT,
    routes,
    webVitalsBudget,
    wcagCompliant: wcagAudit.compliant,
    wcagAudit,
    standaloneMode,
    degraded,
    featureFlags,
    ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
    etag,
    checksumSha256,
  };
}
