import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { type BillingUsageMeterRow } from "../../src/server/prod/db_repositories";

export const F20_CONTRACT = "contracts.telemetry.otel.v1" as const;

export type StripeWebhookSignatureErrorCode =
  | "INVALID_SIGNATURE"
  | "TIMESTAMP_EXPIRED"
  | "MALFORMED_HEADER";

export class StripeWebhookSignatureError extends Error {
  readonly code: StripeWebhookSignatureErrorCode;

  constructor(code: StripeWebhookSignatureErrorCode, message: string) {
    super(message);
    this.name = "StripeWebhookSignatureError";
    this.code = code;
  }
}

export interface VerifyStripeWebhookParams {
  rawPayload: string;
  signatureHeader: string;
  secret: string;
  nowSec: number;
  toleranceSec: number;
}

export interface VerifyStripeWebhookResult {
  verified: true;
  timestampSec: number;
  signatureDigest: string;
}

export function hashPayloadSha256(rawPayload: string): string {
  return createHash("sha256").update(rawPayload, "utf8").digest("hex");
}

function computeStripeHmacHex(
  rawPayload: string,
  secret: string,
  timestampSec: number,
): string {
  const signedPayload = `${timestampSec}.${rawPayload}`;
  return createHmac("sha256", secret)
    .update(signedPayload, "utf8")
    .digest("hex");
}

export function signStripeWebhookPayload(
  rawPayload: string,
  secret: string,
  timestampSec: number,
): string {
  const signature = computeStripeHmacHex(rawPayload, secret, timestampSec);
  return `t=${timestampSec},v1=${signature}`;
}

export function verifyStripeWebhookSignature({
  rawPayload,
  signatureHeader,
  secret,
  nowSec,
  toleranceSec,
}: VerifyStripeWebhookParams): VerifyStripeWebhookResult {
  if (!signatureHeader || typeof signatureHeader !== "string") {
    throw new StripeWebhookSignatureError(
      "MALFORMED_HEADER",
      "Missing Stripe-Signature header",
    );
  }

  let timestampSec: number | undefined;
  const candidateSignatures: string[] = [];

  for (const part of signatureHeader.split(",")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (!value) continue;

    if (key === "t") {
      if (!/^\d+$/.test(value)) {
        throw new StripeWebhookSignatureError(
          "MALFORMED_HEADER",
          "Invalid timestamp component in Stripe-Signature header",
        );
      }
      timestampSec = Number.parseInt(value, 10);
    } else if (key === "v1") {
      if (!/^[0-9a-fA-F]+$/.test(value)) {
        throw new StripeWebhookSignatureError(
          "MALFORMED_HEADER",
          "Invalid v1 signature encoding in Stripe-Signature header",
        );
      }
      candidateSignatures.push(value.toLowerCase());
    }
  }

  if (
    timestampSec === undefined ||
    !Number.isFinite(timestampSec) ||
    candidateSignatures.length === 0
  ) {
    throw new StripeWebhookSignatureError(
      "MALFORMED_HEADER",
      "Stripe-Signature header must include t and at least one v1 signature",
    );
  }

  const ageSec = Math.abs(nowSec - timestampSec);
  if (ageSec > toleranceSec) {
    throw new StripeWebhookSignatureError(
      "TIMESTAMP_EXPIRED",
      `Stripe webhook timestamp outside tolerance window (${ageSec}s > ${toleranceSec}s)`,
    );
  }

  const expectedHex = computeStripeHmacHex(rawPayload, secret, timestampSec);
  const expectedBuf = Buffer.from(expectedHex, "hex");

  let matched = false;
  for (const candidate of candidateSignatures) {
    if (candidate.length !== expectedHex.length) continue;
    const candidateBuf = Buffer.from(candidate, "hex");
    if (
      candidateBuf.length === expectedBuf.length &&
      timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      matched = true;
      break;
    }
  }

  if (!matched) {
    throw new StripeWebhookSignatureError(
      "INVALID_SIGNATURE",
      "Stripe webhook HMAC-SHA256 signature verification failed",
    );
  }

  return {
    verified: true,
    timestampSec,
    signatureDigest: expectedHex,
  };
}

export interface AggregateWindowedUsageParams {
  rows: readonly BillingUsageMeterRow[];
  metricName: string;
  includedQuota: number;
  overageUnitPriceMicros: number;
  hardCap?: number;
}

export interface WindowedUsageSummary {
  totalUnits: number;
  includedUsed: number;
  overageUnits: number;
  estimatedCostUsd: number;
  hardCapExceeded: boolean;
}

export function aggregateWindowedUsage({
  rows,
  metricName,
  includedQuota,
  overageUnitPriceMicros,
  hardCap,
}: AggregateWindowedUsageParams): WindowedUsageSummary {
  let totalUnits = 0;
  for (const row of rows) {
    if (row.metricName === metricName) {
      totalUnits += row.quantity;
    }
  }

  const includedUsed = Math.min(totalUnits, includedQuota);
  const overageUnits = Math.max(0, totalUnits - includedQuota);
  const estimatedCostMicros = overageUnits * overageUnitPriceMicros;
  const estimatedCostUsd = Number((estimatedCostMicros / 1_000_000).toFixed(6));
  const hardCapExceeded = hardCap !== undefined ? totalUnits > hardCap : false;

  return {
    totalUnits,
    includedUsed,
    overageUnits,
    estimatedCostUsd,
    hardCapExceeded,
  };
}
