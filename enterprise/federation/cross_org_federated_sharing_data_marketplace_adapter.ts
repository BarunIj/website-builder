import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import type { FederationCapability } from "./cross_org_federated_sharing_data_marketplace_schema";

export const FEDERATION_NEGOTIATION_SLA_MS = 50 as const;

export interface CapabilityNegotiationResult {
  grantedCapabilities: FederationCapability[];
  rejectedCapabilities: FederationCapability[];
  negotiationMs: number;
  withinSla: boolean;
}

export interface FederationGrantTokenPayload {
  tenantId: string;
  linkId: string;
  peerOrgId: string;
  actorId: string;
  grantedCapabilities: FederationCapability[];
  issuedAt: number;
  expiresAt: number;
  grantSha256: string;
}

export interface VerifyFederationGrantTokenResult {
  valid: boolean;
  payload?: FederationGrantTokenPayload;
  reason?: string;
}

/**
 * Deterministic capability intersection negotiation with SLA measurement (< 50ms).
 */
export function negotiateCapabilityIntersection(
  sharedCapabilities: readonly FederationCapability[],
  requestedCapabilities: readonly FederationCapability[],
  slaMs: number = FEDERATION_NEGOTIATION_SLA_MS,
): CapabilityNegotiationResult {
  const started = performance.now();
  const sharedSet = new Set<FederationCapability>(sharedCapabilities);
  const uniqueRequested = Array.from(new Set(requestedCapabilities)).sort();

  const grantedCapabilities: FederationCapability[] = [];
  const rejectedCapabilities: FederationCapability[] = [];

  for (const capability of uniqueRequested) {
    if (sharedSet.has(capability)) {
      grantedCapabilities.push(capability);
    } else {
      rejectedCapabilities.push(capability);
    }
  }

  const negotiationMs = Math.max(0, performance.now() - started);
  return {
    grantedCapabilities,
    rejectedCapabilities,
    negotiationMs,
    withinSla: negotiationMs < slaMs,
  };
}

/**
 * Deterministic canonical JSON stringification for SHA-256 grant digest computation.
 */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalize(obj[key])}`)
    .join(",")}}`;
}

/**
 * Computes a SHA-256 hex digest for a federation grant or capability set.
 */
export function computeGrantSha256(payload: unknown): string {
  const serialized =
    typeof payload === "string" ? payload : canonicalize(payload);
  return crypto.createHash("sha256").update(serialized, "utf8").digest("hex");
}

function computeHmacHex(encodedPayload: string, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(encodedPayload, "utf8")
    .digest("hex");
}

/**
 * Signs a federation grant payload into an HMAC-SHA256 authenticated token:
 * `<base64url(payload)>.<hex(hmac-sha256)>`.
 */
export function signFederationGrantToken(
  payload: FederationGrantTokenPayload,
  secret: string,
): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signatureHex = computeHmacHex(encodedPayload, secret);
  return `${encodedPayload}.${signatureHex}`;
}

/**
 * Verifies an HMAC-SHA256 signed federation grant token using constant-time comparison
 * and checks expiration.
 */
export function verifyFederationGrantToken(
  token: string,
  secret: string,
  nowMs: number = Date.now(),
): VerifyFederationGrantTokenResult {
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { valid: false, reason: "MALFORMED_TOKEN" };
  }

  const [encodedPayload, signatureHex] = parts;
  if (!encodedPayload || !signatureHex) {
    return { valid: false, reason: "MALFORMED_TOKEN" };
  }

  const expectedHex = computeHmacHex(encodedPayload, secret);
  const actualBuf = Buffer.from(signatureHex, "utf8");
  const expectedBuf = Buffer.from(expectedHex, "utf8");

  if (
    actualBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(actualBuf, expectedBuf)
  ) {
    return { valid: false, reason: "INVALID_SIGNATURE" };
  }

  let parsed: FederationGrantTokenPayload;
  try {
    parsed = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    ) as FederationGrantTokenPayload;
  } catch {
    return { valid: false, reason: "INVALID_PAYLOAD" };
  }

  if (
    typeof parsed.expiresAt !== "number" ||
    !Number.isFinite(parsed.expiresAt) ||
    parsed.expiresAt <= nowMs
  ) {
    return { valid: false, reason: "TOKEN_EXPIRED" };
  }

  return { valid: true, payload: parsed };
}
