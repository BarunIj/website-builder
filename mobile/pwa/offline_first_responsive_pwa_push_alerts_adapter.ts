import {
  canonicalJson,
  hmacSha256Hex,
  sha256Checksum,
  verifyHmacSha256Hex,
} from "../../src/server/prod/runtime_primitives";
import type {
  PwaCacheStrategy,
  PwaOfflineOperation,
} from "./offline_first_responsive_pwa_push_alerts_schema";

export interface PwaManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: "any" | "maskable" | "any maskable";
}

export interface WebAppManifest {
  name: string;
  short_name: string;
  start_url: string;
  scope: string;
  display: "standalone" | "fullscreen" | "minimal-ui" | "browser";
  background_color: string;
  theme_color: string;
  icons: PwaManifestIcon[];
  cache_strategy: PwaCacheStrategy;
}

export interface BuildWebAppManifestInput {
  appName: string;
  shortName?: string;
  startUrl?: string;
  scope?: string;
  display?: "standalone" | "fullscreen" | "minimal-ui" | "browser";
  backgroundColor?: string;
  themeColor?: string;
  cacheStrategy?: PwaCacheStrategy;
  icons?: PwaManifestIcon[];
}

export const DEFAULT_PWA_ICONS: PwaManifestIcon[] = [
  {
    src: "/icons/icon-192x192.png",
    sizes: "192x192",
    type: "image/png",
    purpose: "any maskable",
  },
  {
    src: "/icons/icon-512x512.png",
    sizes: "512x512",
    type: "image/png",
    purpose: "any maskable",
  },
];

export function buildWebAppManifest(
  input: BuildWebAppManifestInput,
): WebAppManifest {
  const startUrl = input.startUrl ?? "/";
  const scope = input.scope ?? (startUrl.startsWith("/") ? "/" : startUrl);
  const shortName = (input.shortName ?? input.appName).slice(0, 12);
  return {
    name: input.appName,
    short_name: shortName,
    start_url: startUrl,
    scope,
    display: input.display ?? "standalone",
    background_color: input.backgroundColor ?? "#ffffff",
    theme_color: input.themeColor ?? "#0f172a",
    icons:
      input.icons && input.icons.length > 0
        ? input.icons
        : DEFAULT_PWA_ICONS.map((icon) => ({ ...icon })),
    cache_strategy: input.cacheStrategy ?? "stale-while-revalidate",
  };
}

export function computeOfflineMutationChecksum(params: {
  cursorId: string;
  clientSeq: number;
  operation: PwaOfflineOperation;
  entityPath: string;
  payload: unknown;
}): string {
  return sha256Checksum({
    cursorId: params.cursorId,
    clientSeq: params.clientSeq,
    operation: params.operation,
    entityPath: params.entityPath,
    payload: params.payload,
  });
}

export interface LighthousePwaCheck {
  id:
    | "manifest"
    | "start_url"
    | "icons"
    | "offline_cache_strategy"
    | "service_worker_scope";
  passed: boolean;
  weight: number;
  detail: string;
}

export interface LighthousePwaAuditInput {
  manifest: Partial<WebAppManifest> | null | undefined;
  serviceWorkerScope?: string | null;
  cacheStrategy?: PwaCacheStrategy | string | null;
}

export interface LighthousePwaAuditResult {
  score: number;
  installable: boolean;
  checks: LighthousePwaCheck[];
}

const VALID_CACHE_STRATEGIES = new Set<string>([
  "stale-while-revalidate",
  "network-first",
  "cache-first",
]);

export function scoreLighthousePwaReadiness(
  input: LighthousePwaAuditInput,
): LighthousePwaAuditResult {
  const manifest = input.manifest ?? null;
  const hasManifest =
    manifest !== null &&
    typeof manifest.name === "string" &&
    manifest.name.trim().length > 0 &&
    typeof manifest.short_name === "string" &&
    manifest.short_name.trim().length > 0;

  const hasStartUrl =
    manifest !== null &&
    typeof manifest.start_url === "string" &&
    manifest.start_url.trim().startsWith("/");

  const icons = Array.isArray(manifest?.icons) ? manifest.icons : [];
  const has192 = icons.some(
    (i) => typeof i?.sizes === "string" && i.sizes.includes("192x192"),
  );
  const has512 = icons.some(
    (i) => typeof i?.sizes === "string" && i.sizes.includes("512x512"),
  );
  const hasIcons = has192 && has512;

  const strategy = input.cacheStrategy ?? manifest?.cache_strategy ?? null;
  const hasCacheStrategy =
    typeof strategy === "string" && VALID_CACHE_STRATEGIES.has(strategy);

  const swScope = input.serviceWorkerScope ?? manifest?.scope ?? null;
  const hasServiceWorkerScope =
    typeof swScope === "string" && swScope.trim().startsWith("/");

  const checks: LighthousePwaCheck[] = [
    {
      id: "manifest",
      passed: hasManifest,
      weight: 20,
      detail: hasManifest
        ? "Web App Manifest defines name and short_name."
        : "Missing Web App Manifest name/short_name.",
    },
    {
      id: "start_url",
      passed: hasStartUrl,
      weight: 20,
      detail: hasStartUrl
        ? `Valid start_url: ${manifest!.start_url}`
        : "Missing or relative start_url (must start with '/').",
    },
    {
      id: "icons",
      passed: hasIcons,
      weight: 20,
      detail: hasIcons
        ? "Includes 192x192 and 512x512 PWA icons."
        : "Missing required 192x192 and/or 512x512 icons.",
    },
    {
      id: "offline_cache_strategy",
      passed: hasCacheStrategy,
      weight: 20,
      detail: hasCacheStrategy
        ? `Offline cache strategy configured: ${strategy}`
        : "Missing or unsupported offline cache strategy.",
    },
    {
      id: "service_worker_scope",
      passed: hasServiceWorkerScope,
      weight: 20,
      detail: hasServiceWorkerScope
        ? `Service worker scope registered: ${swScope}`
        : "Missing or invalid service worker scope.",
    },
  ];

  const score = checks.reduce(
    (sum, check) => sum + (check.passed ? check.weight : 0),
    0,
  );
  const installable =
    hasManifest && hasStartUrl && hasIcons && hasServiceWorkerScope;

  return { score, installable, checks };
}

export interface SignedPushNotificationInput {
  tenantId: string;
  cursorId: string;
  title: string;
  body: string;
  url?: string;
  tag?: string;
  data?: Record<string, unknown>;
  secret: string;
  timestampMs?: number;
}

export interface SignedPushNotificationPayload {
  payload: {
    tenantId: string;
    cursorId: string;
    title: string;
    body: string;
    url: string;
    tag: string;
    data: Record<string, unknown>;
    timestampMs: number;
  };
  canonicalPayload: string;
  signatureAlg: "hmac-sha256";
  signatureHex: string;
}

export function buildSignedPushPayload(
  input: SignedPushNotificationInput,
): SignedPushNotificationPayload {
  const payload = {
    tenantId: input.tenantId,
    cursorId: input.cursorId,
    title: input.title,
    body: input.body,
    url: input.url ?? "/",
    tag: input.tag ?? "pwa-alert",
    data: input.data ?? {},
    timestampMs: input.timestampMs ?? Date.now(),
  };
  const canonicalPayload = canonicalJson(payload);
  const signatureHex = hmacSha256Hex(canonicalPayload, input.secret);
  return {
    payload,
    canonicalPayload,
    signatureAlg: "hmac-sha256",
    signatureHex,
  };
}

export function verifySignedPushPayload(
  signed: Pick<SignedPushNotificationPayload, "payload" | "signatureHex">,
  secret: string,
): boolean {
  const canonicalPayload = canonicalJson(signed.payload);
  return verifyHmacSha256Hex(canonicalPayload, signed.signatureHex, secret);
}
