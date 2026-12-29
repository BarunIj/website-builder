import crypto from "node:crypto";

export const DOCKER_K8S_EXPORT_FEATURE_ID = "R36-F70" as const;

export const PINNED_NODE_ALPINE_IMAGE =
  "node:22.14.0-alpine3.21@sha256:9bef0ef1e268f60627da9ba7d7605e8831d5b56ad07487d24d1aa386336d1944" as const;

export const PINNED_NODE_DEBIAN_IMAGE =
  "node:22.14.0-bookworm-slim@sha256:a41c0d98b2c7d96f0e4f6b2f6f0c1f1a8a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d" as const;

export const NATIVE_DEP_PATTERNS = [
  "better-sqlite3",
  "sharp",
  "bcrypt",
  "canvas",
  "sqlite3",
  "node-gyp",
  "libvips",
  "re2",
  "argon2",
  "glibc",
] as const;

export type DockerK8sExportStatus = "draft" | "ready" | "exported" | "archived";

export type BaseImageFamily = "alpine" | "debian";

export interface DockerK8sExportPayload {
  name: string;
  appName: string;
  imageRepository: string;
  imageTag: string;
  port: number;
  replicas: number;
  dependencies: string[];
  nativeDependencies: string[];
  baseImageFamily: BaseImageFamily;
  baseImage: string;
  includeHelm: boolean;
  includeSbom: boolean;
  vendorPhoneHome: false;
  lastBundleSha256: string | null;
  bundleCount: number;
}

export interface CreateDockerK8sExportInput {
  idempotencyKey: string;
  name: string;
  appName: string;
  imageRepository?: string;
  imageTag?: string;
  port?: number;
  replicas?: number;
  dependencies?: string[];
  includeHelm?: boolean;
  includeSbom?: boolean;
  preferredFamily?: BaseImageFamily;
}

export interface UpdateDockerK8sExportInput {
  expectedVersion: number;
  name?: string;
  imageRepository?: string;
  imageTag?: string;
  port?: number;
  replicas?: number;
  dependencies?: string[];
  includeHelm?: boolean;
  includeSbom?: boolean;
  preferredFamily?: BaseImageFamily;
  status?: DockerK8sExportStatus;
}

export interface GenerateBundleInput {
  dependenciesOverride?: string[];
  preferredFamily?: BaseImageFamily;
  includeHelm?: boolean;
  includeSbom?: boolean;
  appVersion?: string;
  chartVersion?: string;
  vendorPhoneHome?: boolean;
}

export interface CycloneDxComponent {
  type: "library" | "container";
  name: string;
  version: string;
  purl: string;
}

export interface CycloneDxSbomSummary {
  bomFormat: "CycloneDX";
  specVersion: "1.5";
  serialNumber: string;
  version: number;
  metadata: {
    timestamp: string;
    component: {
      type: "application";
      name: string;
      version: string;
    };
    properties: Array<{ name: string; value: string }>;
  };
  components: CycloneDxComponent[];
}

export interface HelmChartBundle {
  chartYaml: string;
  valuesYaml: string;
}

export interface GeneratedExportBundleResult {
  exportId: string;
  bundleId: string;
  baseImageFamily: BaseImageFamily;
  baseImage: string;
  nativeDependencies: string[];
  dockerfile: string;
  helm: HelmChartBundle | null;
  sbom: CycloneDxSbomSummary | null;
  helmIncluded: boolean;
  sbomIncluded: boolean;
  vendorPhoneHome: false;
  bundleSha256: string;
  createdAt: number;
}

export type DockerK8sExportErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "VERSION_CONFLICT"
  | "VENDOR_PHONE_HOME_FORBIDDEN"
  | "CIRCUIT_OPEN";

export class DockerK8sExportServiceError extends Error {
  constructor(
    public readonly code: DockerK8sExportErrorCode,
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "DockerK8sExportServiceError";
  }
}

export function normalizeDependencies(deps: readonly string[] = []): string[] {
  const cleaned = deps.map((d) => d.trim()).filter((d) => d.length > 0);
  return Array.from(new Set(cleaned)).sort();
}

export function detectNativeDependencies(
  dependencies: readonly string[],
): string[] {
  const found: string[] = [];
  for (const dep of dependencies) {
    const baseName = extractPackageName(dep).toLowerCase();
    if (
      NATIVE_DEP_PATTERNS.some(
        (pattern) => baseName === pattern || baseName.startsWith(`${pattern}-`),
      )
    ) {
      found.push(dep);
    }
  }
  return found.sort();
}

export function selectPinnedBaseImage(
  dependencies: readonly string[],
  preferredFamily?: BaseImageFamily,
): {
  family: BaseImageFamily;
  baseImage: string;
  nativeDependencies: string[];
} {
  const nativeDependencies = detectNativeDependencies(dependencies);
  if (nativeDependencies.length > 0) {
    return {
      family: "debian",
      baseImage: PINNED_NODE_DEBIAN_IMAGE,
      nativeDependencies,
    };
  }
  if (preferredFamily === "debian") {
    return {
      family: "debian",
      baseImage: PINNED_NODE_DEBIAN_IMAGE,
      nativeDependencies,
    };
  }
  return {
    family: "alpine",
    baseImage: PINNED_NODE_ALPINE_IMAGE,
    nativeDependencies,
  };
}

export function extractPackageName(spec: string): string {
  const trimmed = spec.trim();
  if (trimmed.startsWith("@")) {
    const secondAt = trimmed.indexOf("@", 1);
    return secondAt === -1 ? trimmed : trimmed.slice(0, secondAt);
  }
  const at = trimmed.indexOf("@");
  return at === -1 ? trimmed : trimmed.slice(0, at);
}

export function extractPackageVersion(spec: string): string {
  const trimmed = spec.trim();
  if (trimmed.startsWith("@")) {
    const secondAt = trimmed.indexOf("@", 1);
    return secondAt === -1 ? "0.0.0" : trimmed.slice(secondAt + 1) || "0.0.0";
  }
  const at = trimmed.indexOf("@");
  return at === -1 ? "0.0.0" : trimmed.slice(at + 1) || "0.0.0";
}

export function sanitizeSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
}

export function buildDockerfile(params: {
  appName: string;
  port: number;
  baseImage: string;
  family: BaseImageFamily;
  nativeDependencies: readonly string[];
}): string {
  const systemSetup =
    params.family === "debian"
      ? [
          "RUN apt-get update && apt-get install -y --no-install-recommends \\",
          "    python3 make g++ ca-certificates \\",
          "  && rm -rf /var/lib/apt/lists/*",
        ].join("\n")
      : "RUN apk add --no-cache ca-certificates";

  const runtimeUser =
    params.family === "debian"
      ? "RUN groupadd --system app && useradd --system --gid app --home /app app"
      : "RUN addgroup -S app && adduser -S app -G app";

  const nativeNote =
    params.nativeDependencies.length > 0
      ? `# Native dependencies detected: ${params.nativeDependencies.join(", ")}`
      : "# Pure JS runtime dependencies (pinned Alpine image)";

  return [
    `# Self-hosted multi-stage Dockerfile for ${params.appName}`,
    nativeNote,
    "# Vendor phone-home: DISABLED (zero outbound telemetry)",
    "",
    `FROM ${params.baseImage} AS deps`,
    "WORKDIR /app",
    systemSetup,
    "COPY package.json package-lock.json* ./",
    "RUN npm ci --ignore-scripts=false",
    "",
    `FROM ${params.baseImage} AS builder`,
    "WORKDIR /app",
    "COPY --from=deps /app/node_modules ./node_modules",
    "COPY . .",
    "ENV NODE_ENV=production",
    "ENV TELEMETRY_DISABLED=1",
    "ENV VENDOR_PHONE_HOME=false",
    "RUN npm run build",
    "",
    `FROM ${params.baseImage} AS runner`,
    "WORKDIR /app",
    "ENV NODE_ENV=production",
    "ENV TELEMETRY_DISABLED=1",
    "ENV VENDOR_PHONE_HOME=false",
    `ENV PORT=${params.port}`,
    runtimeUser,
    "COPY --from=builder --chown=app:app /app/dist ./dist",
    "COPY --from=builder --chown=app:app /app/node_modules ./node_modules",
    "COPY --from=builder --chown=app:app /app/package.json ./package.json",
    "USER app",
    `EXPOSE ${params.port}`,
    `HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1:${params.port}/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"`,
    'CMD ["node", "dist/server.js"]',
    "",
  ].join("\n");
}

export function buildHelmChartYaml(params: {
  chartName: string;
  appVersion: string;
  chartVersion: string;
}): string {
  return [
    "apiVersion: v2",
    `name: ${params.chartName}`,
    `description: Self-hosted Kubernetes Helm chart for ${params.chartName} (zero vendor phone-home)`,
    "type: application",
    `version: ${params.chartVersion}`,
    `appVersion: "${params.appVersion}"`,
    "keywords:",
    "  - self-hosted",
    "  - zero-phone-home",
    "",
  ].join("\n");
}

export function buildHelmValuesYaml(params: {
  appName: string;
  imageRepository: string;
  imageTag: string;
  port: number;
  replicas: number;
}): string {
  return [
    `replicaCount: ${params.replicas}`,
    "",
    "image:",
    `  repository: ${params.imageRepository}`,
    `  tag: "${params.imageTag}"`,
    "  pullPolicy: IfNotPresent",
    "",
    "service:",
    "  type: ClusterIP",
    `  port: ${params.port}`,
    "",
    "env:",
    '  NODE_ENV: "production"',
    `  PORT: "${params.port}"`,
    '  TELEMETRY_DISABLED: "1"',
    '  VENDOR_PHONE_HOME: "false"',
    "",
    "securityContext:",
    "  runAsNonRoot: true",
    "  allowPrivilegeEscalation: false",
    "  readOnlyRootFilesystem: true",
    "",
    "egressPolicy:",
    "  vendorPhoneHome: false",
    "  allowTelemetry: false",
    "",
    "app:",
    `  name: ${params.appName}`,
    "",
  ].join("\n");
}

export function buildCycloneDxSbom(params: {
  componentName: string;
  version: string;
  dependencies: readonly string[];
  baseImage: string;
  generatedAtIso: string;
}): CycloneDxSbomSummary {
  const components: CycloneDxComponent[] = [
    {
      type: "container",
      name: params.baseImage.split("@")[0] ?? params.baseImage,
      version: params.baseImage.split("@")[1] ?? "pinned",
      purl: `pkg:oci/${encodeURIComponent(params.baseImage)}`,
    },
    ...params.dependencies.map((dep): CycloneDxComponent => {
      const name = extractPackageName(dep);
      const version = extractPackageVersion(dep);
      return {
        type: "library",
        name,
        version,
        purl: `pkg:npm/${encodeURIComponent(name)}@${encodeURIComponent(version)}`,
      };
    }),
  ];

  const serialDigest = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        componentName: params.componentName,
        version: params.version,
        baseImage: params.baseImage,
        dependencies: params.dependencies,
      }),
      "utf8",
    )
    .digest("hex")
    .slice(0, 32);

  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber: `urn:uuid:${serialDigest.slice(0, 8)}-${serialDigest.slice(8, 12)}-${serialDigest.slice(12, 16)}-${serialDigest.slice(16, 20)}-${serialDigest.slice(20, 32)}`,
    version: 1,
    metadata: {
      timestamp: params.generatedAtIso,
      component: {
        type: "application",
        name: params.componentName,
        version: params.version,
      },
      properties: [
        { name: "selfHosted", value: "true" },
        { name: "vendorPhoneHome", value: "false" },
        { name: "baseImage", value: params.baseImage },
      ],
    },
    components,
  };
}

export function computeBundleSha256(params: {
  exportId: string;
  baseImage: string;
  dockerfile: string;
  helm: HelmChartBundle | null;
  sbom: CycloneDxSbomSummary | null;
  vendorPhoneHome: false;
}): string {
  const hash = crypto.createHash("sha256");
  hash.update(
    JSON.stringify({
      exportId: params.exportId,
      baseImage: params.baseImage,
      dockerfile: params.dockerfile,
      helm: params.helm,
      sbom: params.sbom,
      vendorPhoneHome: params.vendorPhoneHome,
    }),
    "utf8",
  );
  return hash.digest("hex");
}
