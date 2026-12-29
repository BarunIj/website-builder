import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { performance } from "node:perf_hooks";

export const OWNXX_PROVIDER_UNAVAILABLE = "OWNxx_PROVIDER_UNAVAILABLE" as const;
export const CROSS_REPO_HOP_SLA_MS = 25;
export const STANDALONE_FALLBACK_SLA_MS = 500;

export interface OidcRebacContextClaims {
  sub: string;
  tenantId: string;
  platformId: string;
  scopes: string[];
  zedToken?: string;
  iat: number;
  exp: number;
  jti: string;
}

export type VerifyContextTokenResult =
  | { valid: true; claims: OidcRebacContextClaims }
  | { valid: false; reason: string };

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, "base64url").toString("utf8");
}

function hmacSha256(data: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(data, "utf8").digest();
}

export function signContextToken(
  claims: Omit<OidcRebacContextClaims, "iat" | "exp" | "jti"> & {
    iat?: number;
    exp?: number;
    jti?: string;
    ttlSeconds?: number;
  },
  secret: string,
): string {
  if (!secret || secret.length === 0) {
    throw new Error("signingSecret must be a non-empty string");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = claims.ttlSeconds ?? 300;
  const fullClaims: OidcRebacContextClaims = {
    sub: claims.sub,
    tenantId: claims.tenantId,
    platformId: claims.platformId,
    scopes: [...claims.scopes],
    ...(claims.zedToken ? { zedToken: claims.zedToken } : {}),
    iat: claims.iat ?? nowSec,
    exp: claims.exp ?? (claims.iat ?? nowSec) + ttl,
    jti: claims.jti ?? randomUUID(),
  };

  const headerSegment = base64UrlEncode(
    JSON.stringify({ alg: "HS256", typ: "JWT" }),
  );
  const payloadSegment = base64UrlEncode(JSON.stringify(fullClaims));
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const signature = hmacSha256(signingInput, secret).toString("base64url");

  return `${signingInput}.${signature}`;
}

export function verifyContextToken(
  token: string,
  secret: string,
  nowMs: number = Date.now(),
): VerifyContextTokenResult {
  if (!secret || secret.length === 0) {
    return { valid: false, reason: "missing_secret" };
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    return { valid: false, reason: "malformed_token" };
  }

  const [headerSegment, payloadSegment, signatureSegment] = parts;
  if (!headerSegment || !payloadSegment || !signatureSegment) {
    return { valid: false, reason: "malformed_token" };
  }

  const signingInput = `${headerSegment}.${payloadSegment}`;
  const expectedSig = hmacSha256(signingInput, secret);

  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(signatureSegment, "base64url");
  } catch {
    return { valid: false, reason: "invalid_signature_encoding" };
  }

  if (
    expectedSig.length !== actualSig.length ||
    !timingSafeEqual(expectedSig, actualSig)
  ) {
    return { valid: false, reason: "signature_mismatch" };
  }

  let parsedClaims: OidcRebacContextClaims;
  try {
    parsedClaims = JSON.parse(
      base64UrlDecode(payloadSegment),
    ) as OidcRebacContextClaims;
  } catch {
    return { valid: false, reason: "invalid_payload_json" };
  }

  if (
    typeof parsedClaims.sub !== "string" ||
    typeof parsedClaims.tenantId !== "string" ||
    typeof parsedClaims.platformId !== "string" ||
    !Array.isArray(parsedClaims.scopes) ||
    typeof parsedClaims.iat !== "number" ||
    typeof parsedClaims.exp !== "number" ||
    typeof parsedClaims.jti !== "string"
  ) {
    return { valid: false, reason: "invalid_claims" };
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (parsedClaims.exp <= nowSec) {
    return { valid: false, reason: "token_expired" };
  }

  return { valid: true, claims: parsedClaims };
}

export interface BuildCloudEventInput<TData = Record<string, unknown>> {
  type: string;
  source: string;
  subject: string;
  data: TData;
}

export interface CloudEventEnvelope<TData = Record<string, unknown>> {
  specversion: "1.0";
  id: string;
  type: string;
  source: string;
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: TData;
}

/**
 * CloudEvents 1.0 builder matching the repository `buildCloudEvent({ type, source, subject, data })`
 * contract (intentionally excludes `tenantId` from top-level parameters).
 */
export function buildCloudEvent<TData = Record<string, unknown>>(
  input: BuildCloudEventInput<TData>,
): CloudEventEnvelope<TData> {
  return {
    specversion: "1.0",
    id: randomUUID(),
    type: input.type,
    source: input.source,
    subject: input.subject,
    time: new Date().toISOString(),
    datacontenttype: "application/json",
    data: input.data,
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([a], [b]) => a.localeCompare(b),
  );
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(",")}}`;
}

export function computeEventSha256(event: CloudEventEnvelope<unknown>): string {
  return createHash("sha256")
    .update(stableStringify(event), "utf8")
    .digest("hex");
}

interface BreakerEntry {
  failures: number;
  openedAtMs: number | null;
}

/**
 * Per-tenant circuit breaker matching `TenantCircuitBreaker(5, 30_000, 30_000)`.
 */
export class TenantCircuitBreaker {
  private readonly entries = new Map<string, BreakerEntry>();

  constructor(
    private readonly failureThreshold: number = 5,
    private readonly openDurationMs: number = 30_000,
    private readonly halfOpenCooldownMs: number = 30_000,
  ) {}

  isOpen(tenantId: string, nowMs: number = Date.now()): boolean {
    const entry = this.entries.get(tenantId);
    if (!entry || entry.openedAtMs === null) {
      return false;
    }
    const elapsed = nowMs - entry.openedAtMs;
    if (elapsed >= this.openDurationMs + this.halfOpenCooldownMs) {
      entry.openedAtMs = null;
      entry.failures = 0;
      return false;
    }
    if (elapsed >= this.openDurationMs) {
      return false;
    }
    return true;
  }

  recordFailure(tenantId: string, nowMs: number = Date.now()): void {
    const entry = this.entries.get(tenantId) ?? {
      failures: 0,
      openedAtMs: null,
    };
    entry.failures += 1;
    if (entry.failures >= this.failureThreshold && entry.openedAtMs === null) {
      entry.openedAtMs = nowMs;
    }
    this.entries.set(tenantId, entry);
  }

  recordSuccess(tenantId: string): void {
    this.entries.set(tenantId, { failures: 0, openedAtMs: null });
  }
}

export interface StandaloneFallbackOutcome<TResult = Record<string, unknown>> {
  degraded: boolean;
  standaloneFallbackUsed: boolean;
  errorCode?: typeof OWNXX_PROVIDER_UNAVAILABLE;
  hopMs: number;
  withinSla: boolean;
  result: TResult;
}

export async function executeWithStandaloneFallback<
  TResult = Record<string, unknown>,
>(params: {
  targetRepo: string;
  eventType: string;
  simulatePeerOutage?: boolean;
  circuitOpen?: boolean;
  invokePeer?: () => Promise<TResult> | TResult;
  localFallback?: () => TResult;
}): Promise<StandaloneFallbackOutcome<TResult>> {
  const started = performance.now();

  const runLocalFallback = (): StandaloneFallbackOutcome<TResult> => {
    const fallbackResult = params.localFallback
      ? params.localFallback()
      : ({
          mode: "standalone-local",
          targetRepo: params.targetRepo,
          eventType: params.eventType,
          errorCode: OWNXX_PROVIDER_UNAVAILABLE,
          queuedLocally: true,
        } as unknown as TResult);
    const hopMs = Number((performance.now() - started).toFixed(3));
    return {
      degraded: true,
      standaloneFallbackUsed: true,
      errorCode: OWNXX_PROVIDER_UNAVAILABLE,
      hopMs,
      withinSla: hopMs < STANDALONE_FALLBACK_SLA_MS,
      result: fallbackResult,
    };
  };

  if (params.simulatePeerOutage || params.circuitOpen) {
    return runLocalFallback();
  }

  try {
    const result = params.invokePeer
      ? await params.invokePeer()
      : ({
          mode: "peer-direct",
          targetRepo: params.targetRepo,
          eventType: params.eventType,
          delivered: true,
        } as unknown as TResult);
    const hopMs = Number((performance.now() - started).toFixed(3));
    return {
      degraded: false,
      standaloneFallbackUsed: false,
      hopMs,
      withinSla: hopMs < CROSS_REPO_HOP_SLA_MS,
      result,
    };
  } catch {
    return runLocalFallback();
  }
}
