import crypto from "node:crypto";
import { sha256Checksum } from "../../src/server/prod/runtime_primitives";
import { CONTRACT_VERSION } from "./r37_embedded_analytics_executive_dashboards_schema";

export interface Rs256KeyPair {
  publicKeyPem: string;
  privateKeyPem: string;
  kid: string;
}

export interface EmbedJwtHeader {
  alg: "RS256";
  typ: "JWT";
  kid: string;
}

export interface EmbedJwtPayload {
  iss: string;
  sub: string;
  aud: string;
  jti: string;
  iat: number;
  exp: number;
  tenantId: string;
  dashboardId: string;
  rlsFilters: Record<string, unknown>;
  contract: string;
}

export interface MintRs256EmbedJwtParams {
  privateKeyPem: string;
  kid: string;
  tenantId: string;
  dashboardId: string;
  subject: string;
  rlsFilters?: Record<string, unknown>;
  ttlSeconds?: number;
  nowSec?: number;
}

export interface MintRs256EmbedJwtResult {
  token: string;
  jti: string;
  expiresAtMs: number;
  tokenSha256: string;
}

export interface VerifyRs256EmbedJwtParams {
  token: string;
  publicKeyPem: string;
  expectedTenantId?: string;
  nowSec?: number;
}

export type VerifyRs256EmbedJwtResult =
  | { valid: true; payload: EmbedJwtPayload }
  | { valid: false; reason: string };

function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64url");
}

function base64UrlDecodeToString(input: string): string {
  return Buffer.from(input, "base64url").toString("utf8");
}

export function generateRs256KeyPair(kid?: string): Rs256KeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    kid: kid ?? `r37-bi-${crypto.randomUUID().slice(0, 8)}`,
  };
}

export function mintRs256EmbedJwt(
  params: MintRs256EmbedJwtParams,
): MintRs256EmbedJwtResult {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const ttlSeconds = params.ttlSeconds ?? 600;
  const exp = nowSec + ttlSeconds;
  const jti = `jti_${crypto.randomUUID()}`;

  const header: EmbedJwtHeader = {
    alg: "RS256",
    typ: "JWT",
    kid: params.kid,
  };

  const payload: EmbedJwtPayload = {
    iss: "atelier.analytics.bi",
    sub: params.subject,
    aud: "atelier.embed.dashboard",
    jti,
    iat: nowSec,
    exp,
    tenantId: params.tenantId,
    dashboardId: params.dashboardId,
    rlsFilters: params.rlsFilters ?? {},
    contract: CONTRACT_VERSION,
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput, "utf8");
  signer.end();
  const signature = signer.sign(params.privateKeyPem);
  const encodedSignature = base64UrlEncode(signature);

  const token = `${signingInput}.${encodedSignature}`;
  const expiresAtMs = exp * 1000;
  const tokenSha256 = sha256Checksum(token);

  return {
    token,
    jti,
    expiresAtMs,
    tokenSha256,
  };
}

export function verifyRs256EmbedJwt(
  params: VerifyRs256EmbedJwtParams,
): VerifyRs256EmbedJwtResult {
  const parts = params.token.split(".");
  if (parts.length !== 3) {
    return { valid: false, reason: "MALFORMED_JWT" };
  }

  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (!encodedHeader || !encodedPayload || !encodedSignature) {
    return { valid: false, reason: "MALFORMED_JWT" };
  }

  let header: Partial<EmbedJwtHeader>;
  try {
    header = JSON.parse(
      base64UrlDecodeToString(encodedHeader),
    ) as Partial<EmbedJwtHeader>;
  } catch {
    return { valid: false, reason: "INVALID_HEADER_JSON" };
  }

  if (header.alg !== "RS256") {
    return { valid: false, reason: "UNSUPPORTED_ALG" };
  }

  const signingInput = `${encodedHeader}.${encodedPayload}`;
  let signatureValid = false;
  try {
    const verifier = crypto.createVerify("RSA-SHA256");
    verifier.update(signingInput, "utf8");
    verifier.end();
    const signatureBuffer = Buffer.from(encodedSignature, "base64url");
    signatureValid = verifier.verify(params.publicKeyPem, signatureBuffer);
  } catch {
    return { valid: false, reason: "SIGNATURE_VERIFICATION_ERROR" };
  }

  if (!signatureValid) {
    return { valid: false, reason: "INVALID_SIGNATURE" };
  }

  let payload: EmbedJwtPayload;
  try {
    payload = JSON.parse(
      base64UrlDecodeToString(encodedPayload),
    ) as EmbedJwtPayload;
  } catch {
    return { valid: false, reason: "INVALID_PAYLOAD_JSON" };
  }

  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
    return { valid: false, reason: "TOKEN_EXPIRED" };
  }

  if (
    params.expectedTenantId !== undefined &&
    payload.tenantId !== params.expectedTenantId
  ) {
    return { valid: false, reason: "TENANT_MISMATCH" };
  }

  return { valid: true, payload };
}
