import crypto from "node:crypto";
import {
  buildCloudEvent,
  type CloudEventEnvelope,
  hmacSha256Hex,
  sha256Checksum,
} from "../../src/server/prod/runtime_primitives";
import type {
  CloudEdgeDeployCreateParsed,
  CloudEdgeDeployProvider,
} from "./one_click_cloud_edge_deployment_bridge_schema";

export const DEPLOY_BRIDGE_UNAVAILABLE_CODE =
  "OWN13_DEPLOY_BRIDGE_UNAVAILABLE" as const;

export const MIN_WEBHOOK_SIGNING_SECRET_LENGTH = 32;

const HEX_SHA256_PATTERN = /^[0-9a-fA-F]{64}$/;

export class CloudEdgeDeployBridgeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "CloudEdgeDeployBridgeError";
  }
}

export interface RetryBackoffStep {
  attempt: number;
  baseDelayMs: number;
  jitterMs: number;
  delayMs: number;
}

export interface SignedWebhookDispatch {
  url: string;
  signatureHeader: "x-atelier-signature-256";
  signature: string;
  payloadChecksum: string;
  event: CloudEventEnvelope<{
    tenantId: string;
    projectId: string;
    targetProvider: CloudEdgeDeployProvider;
    region: string;
    artifactDigest: string;
    deploymentDigest: string;
    deploymentUrl: string;
  }>;
}

export interface CloudEdgeDeployAdapterRequest {
  tenantId: string;
  actorId: string;
  idempotencyKey: string;
  input: CloudEdgeDeployCreateParsed;
  webhookSigningSecret?: string;
}

export interface CloudEdgeDeployAdapterResult {
  deploymentUrl: string;
  deploymentDigest: string;
  retrySchedule: RetryBackoffStep[];
  webhookDispatch: SignedWebhookDispatch | null;
}

export interface CloudEdgeDeployAdapter {
  deploy(request: CloudEdgeDeployAdapterRequest): CloudEdgeDeployAdapterResult;
}

/**
 * Verifies an HMAC-SHA256 webhook signature using constant-time comparison.
 * Accepts either a raw 64-char hex digest or a `sha256=<hex>` header value.
 * Fails closed if the secret is shorter than 32 chars, malformed, or buffer lengths differ.
 */
export function verifyWebhookSignature(
  payloadJson: string,
  signatureHex: string,
  secret: string,
): boolean {
  if (
    typeof payloadJson !== "string" ||
    typeof signatureHex !== "string" ||
    typeof secret !== "string" ||
    secret.length < MIN_WEBHOOK_SIGNING_SECRET_LENGTH
  ) {
    return false;
  }

  const normalizedHex = signatureHex.startsWith("sha256=")
    ? signatureHex.slice("sha256=".length)
    : signatureHex;

  if (!HEX_SHA256_PATTERN.test(normalizedHex)) {
    return false;
  }

  const expectedHex = hmacSha256Hex(payloadJson, secret);
  const actualBuf = Buffer.from(normalizedHex.toLowerCase(), "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");

  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Computes deterministic exponential backoff with SHA-256 derived jitter:
 * `baseMs * 2^attempt + deterministicJitter` (capped at `maxDelayMs` before jitter).
 */
export function computeExponentialJitterBackoffMs(params: {
  seed: string;
  attempt: number;
  baseMs?: number;
  maxDelayMs?: number;
}): number {
  const baseMs = params.baseMs ?? 250;
  const maxDelayMs = params.maxDelayMs ?? 30_000;
  const safeAttempt = Math.max(0, Math.floor(params.attempt));
  const exponentialDelayMs = Math.min(maxDelayMs, baseMs * 2 ** safeAttempt);
  const attemptHash = sha256Checksum(`${params.seed}:backoff:${safeAttempt}`);
  const hashInt = Number.parseInt(attemptHash.slice(0, 8), 16);
  const jitterRatio = hashInt / 0xffffffff;
  const deterministicJitter = Math.round(
    exponentialDelayMs * 0.25 * jitterRatio,
  );
  return exponentialDelayMs + deterministicJitter;
}

/**
 * Builds a deterministic exponential backoff schedule with SHA-256 derived jitter.
 */
export function buildDeterministicRetrySchedule(params: {
  seed: string;
  maxRetries: number;
  baseMs?: number;
  maxDelayMs?: number;
}): RetryBackoffStep[] {
  const baseMs = params.baseMs ?? 250;
  const maxDelayMs = params.maxDelayMs ?? 30_000;
  const steps: RetryBackoffStep[] = [];

  for (let attempt = 1; attempt <= params.maxRetries; attempt += 1) {
    const baseDelayMs = Math.min(maxDelayMs, baseMs * 2 ** (attempt - 1));
    const attemptHash = sha256Checksum(`${params.seed}:retry:${attempt}`);
    const hashInt = Number.parseInt(attemptHash.slice(0, 8), 16);
    const jitterRatio = hashInt / 0xffffffff;
    const jitterMs = Math.round(baseDelayMs * 0.25 * jitterRatio);
    steps.push({
      attempt,
      baseDelayMs,
      jitterMs,
      delayMs: baseDelayMs + jitterMs,
    });
  }

  return steps;
}

function sanitizeHostSegment(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return normalized.length > 0 ? normalized : "site";
}

function buildImmutableDeploymentUrl(params: {
  provider: CloudEdgeDeployProvider;
  projectId: string;
  region: string;
  deploymentDigest: string;
}): string {
  const projectSlug = sanitizeHostSegment(params.projectId);
  const regionSlug = sanitizeHostSegment(params.region);
  const shortDigest = params.deploymentDigest.slice(0, 12);

  switch (params.provider) {
    case "cloudflare-pages":
      return `https://${shortDigest}.${projectSlug}.pages.dev`;
    case "vercel":
      return `https://${projectSlug}-${shortDigest}.vercel.app`;
    case "fly-io":
      return `https://${projectSlug}-${shortDigest}.fly.dev`;
    case "docker-edge":
      return `https://${regionSlug}.edge.docker.internal/${projectSlug}/${shortDigest}`;
  }
}

export class DefaultCloudEdgeDeployAdapter implements CloudEdgeDeployAdapter {
  deploy(request: CloudEdgeDeployAdapterRequest): CloudEdgeDeployAdapterResult {
    const { tenantId, idempotencyKey, input, webhookSigningSecret } = request;

    if (input.simulateDegraded === true) {
      throw new CloudEdgeDeployBridgeError(
        DEPLOY_BRIDGE_UNAVAILABLE_CODE,
        `Upstream provider ${input.targetProvider} in region ${input.region} is unavailable.`,
      );
    }

    const deploymentDigest = sha256Checksum({
      tenantId,
      projectId: input.projectId,
      targetProvider: input.targetProvider,
      region: input.region,
      artifactDigest: input.artifactDigest,
      idempotencyKey,
    });

    const deploymentUrl = buildImmutableDeploymentUrl({
      provider: input.targetProvider,
      projectId: input.projectId,
      region: input.region,
      deploymentDigest,
    });

    const retrySchedule = buildDeterministicRetrySchedule({
      seed: deploymentDigest,
      maxRetries: input.maxRetries,
    });

    let webhookDispatch: SignedWebhookDispatch | null = null;
    if (input.webhookUrl) {
      if (
        !webhookSigningSecret ||
        webhookSigningSecret.length < MIN_WEBHOOK_SIGNING_SECRET_LENGTH
      ) {
        throw new CloudEdgeDeployBridgeError(
          "WEBHOOK_SIGNING_SECRET_INVALID",
          `Webhook signing secret must be at least ${MIN_WEBHOOK_SIGNING_SECRET_LENGTH} characters.`,
        );
      }

      const webhookEvent = buildCloudEvent({
        type: "com.atelier.r36.one_click_cloud_edge_deployment_bridge.webhook.v1",
        source: "/core/one-click/deployment-bridge",
        subject: deploymentDigest,
        data: {
          tenantId,
          projectId: input.projectId,
          targetProvider: input.targetProvider,
          region: input.region,
          artifactDigest: input.artifactDigest,
          deploymentDigest,
          deploymentUrl,
        },
      });

      const serializedPayload = JSON.stringify(webhookEvent);
      const signatureHex = hmacSha256Hex(
        serializedPayload,
        webhookSigningSecret,
      );

      webhookDispatch = {
        url: input.webhookUrl,
        signatureHeader: "x-atelier-signature-256",
        signature: `sha256=${signatureHex}`,
        payloadChecksum: sha256Checksum(serializedPayload),
        event: webhookEvent,
      };
    }

    return {
      deploymentUrl,
      deploymentDigest,
      retrySchedule,
      webhookDispatch,
    };
  }
}
