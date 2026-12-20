import crypto from "node:crypto";
import type { SovereignBundleCreateInput } from "./air_gapped_sovereign_docker_helm_bundle_schema";

export interface SovereignManifestArtifact {
  chartYaml: string;
  valuesYaml: string;
  airGapPolicy: {
    egressBlocked: boolean;
    registryMirror: string;
    pinnedImageCount: number;
    allDigestsPinned: boolean;
  };
  bundleSha256: string;
  signatureHmacSha256: string;
  estimatedColdBootMs: number;
  withinSla: boolean;
}

export function renderSovereignHelmBundle(
  input: SovereignBundleCreateInput,
  signingSecret: string,
  observedColdBootMs?: number,
): SovereignManifestArtifact {
  const chartYaml = [
    "apiVersion: v2",
    `name: ${input.releaseName}`,
    `version: ${input.chartVersion}`,
    `appVersion: "${input.chartVersion}"`,
    'description: "Air-gapped sovereign Atelier Website Builder deployment bundle"',
  ].join("\n");

  const mirroredImages = input.images.map(
    (img) =>
      `  - image: "${input.registryMirror}/${img.name}@${img.digestSha256}"\n    tag: "${img.tag}"`,
  );

  const valuesYaml = [
    `replicaCount: ${input.replicas}`,
    `airGapped: ${input.airGapped ? "true" : "false"}`,
    `registryMirror: "${input.registryMirror}"`,
    `tlsSecretEnabled: ${input.enableTlsSecretRef ? "true" : "false"}`,
    "images:",
    ...mirroredImages,
  ].join("\n");

  const canonical = `${chartYaml}\n---\n${valuesYaml}`;
  const bundleSha256 = crypto
    .createHash("sha256")
    .update(canonical, "utf8")
    .digest("hex");

  const signatureHmacSha256 = crypto
    .createHmac("sha256", signingSecret)
    .update(bundleSha256, "utf8")
    .digest("hex");

  const estimatedColdBootMs =
    observedColdBootMs ?? 12_000 + input.images.length * 4_500;

  return {
    chartYaml,
    valuesYaml,
    airGapPolicy: {
      egressBlocked: input.airGapped,
      registryMirror: input.registryMirror,
      pinnedImageCount: input.images.length,
      allDigestsPinned: input.images.every((i) =>
        /^sha256:[a-f0-9]{64}$/.test(i.digestSha256),
      ),
    },
    bundleSha256,
    signatureHmacSha256,
    estimatedColdBootMs,
    withinSla: estimatedColdBootMs < 90_000,
  };
}

export function verifyBundleSignature(
  bundleSha256: string,
  signatureHex: string,
  signingSecret: string,
): boolean {
  const expected = crypto
    .createHmac("sha256", signingSecret)
    .update(bundleSha256, "utf8")
    .digest("hex");
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(signatureHex, "hex");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
