import crypto from "node:crypto";
import {
  hmacSha256Hex,
  sha256Checksum,
  verifyHmacSha256Hex,
} from "../../src/server/prod/runtime_primitives";

export interface DkimKeyPair {
  publicKeyPem: string;
  privateKeyPem: string;
}

export interface SignedDkimMessage {
  messageId: string;
  dkimSignatureHeader: string;
  bodyHashBase64: string;
  mtaStsPolicyText: string;
  envelopeSha256: string;
}

export function generateDkimRsaKeyPair(): DkimKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

export function buildMtaStsPolicy(params: {
  domain: string;
  mode: "enforce" | "testing" | "none";
  maxAgeSeconds: number;
}): string {
  return [
    "version: STSv1",
    `mode: ${params.mode}`,
    `mx: mail.${params.domain}`,
    `max_age: ${params.maxAgeSeconds}`,
  ].join("\n");
}

export function signDkimEmail(params: {
  privateKeyPem: string;
  domain: string;
  selector: string;
  fromAddress: string;
  toAddress: string;
  subject: string;
  textBody: string;
  mtaStsMode: "enforce" | "testing" | "none";
  mtaStsMaxAgeSeconds: number;
}): SignedDkimMessage {
  const bodyHashBase64 = crypto
    .createHash("sha256")
    .update(params.textBody.replace(/\r?\n/g, "\r\n"), "utf8")
    .digest("base64");

  const canonicalHeaders = [
    `from:${params.fromAddress.trim()}`,
    `to:${params.toAddress.trim()}`,
    `subject:${params.subject.trim()}`,
    `bh:${bodyHashBase64}`,
  ].join("\r\n");

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(canonicalHeaders, "utf8");
  signer.end();
  const signatureBase64 = signer.sign(params.privateKeyPem, "base64");

  const dkimSignatureHeader = `v=1; a=rsa-sha256; c=relaxed/relaxed; d=${params.domain}; s=${params.selector}; h=from:to:subject; bh=${bodyHashBase64}; b=${signatureBase64}`;
  const mtaStsPolicyText = buildMtaStsPolicy({
    domain: params.domain,
    mode: params.mtaStsMode,
    maxAgeSeconds: params.mtaStsMaxAgeSeconds,
  });
  const messageId = `<${crypto.randomUUID()}@${params.domain}>`;
  const envelopeSha256 = sha256Checksum({
    messageId,
    from: params.fromAddress,
    to: params.toAddress,
    bodyHashBase64,
  });
  return {
    messageId,
    dkimSignatureHeader,
    bodyHashBase64,
    mtaStsPolicyText,
    envelopeSha256,
  };
}

export function verifyDkimEmailSignature(params: {
  publicKeyPem: string;
  fromAddress: string;
  toAddress: string;
  subject: string;
  textBody: string;
  dkimSignatureHeader: string;
}): boolean {
  const bhMatch = /bh=([^;\s]+)/.exec(params.dkimSignatureHeader);
  const bMatch = /b=([^;\s]+)/.exec(params.dkimSignatureHeader);
  if (!bhMatch?.[1] || !bMatch?.[1]) return false;

  const expectedBh = crypto
    .createHash("sha256")
    .update(params.textBody.replace(/\r?\n/g, "\r\n"), "utf8")
    .digest("base64");
  if (bhMatch[1] !== expectedBh) return false;

  const canonicalHeaders = [
    `from:${params.fromAddress.trim()}`,
    `to:${params.toAddress.trim()}`,
    `subject:${params.subject.trim()}`,
    `bh:${expectedBh}`,
  ].join("\r\n");

  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(canonicalHeaders, "utf8");
  verifier.end();
  return verifier.verify(params.publicKeyPem, bMatch[1], "base64");
}

export function signInboundReplyPayload(
  payload: {
    messageId: string;
    fromAddress: string;
    toAddress: string;
    inReplyToThreadId: string;
    timestampSec: number;
  },
  secret: string,
): string {
  const canonical = `${payload.timestampSec}.${payload.messageId}.${payload.fromAddress}.${payload.toAddress}.${payload.inReplyToThreadId}`;
  return hmacSha256Hex(canonical, secret);
}

export function verifyInboundReplySignature(params: {
  messageId: string;
  fromAddress: string;
  toAddress: string;
  inReplyToThreadId: string;
  timestampSec: number;
  signatureHex: string;
  secret: string;
  nowSec?: number;
  toleranceSec?: number;
}): boolean {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const tolerance = params.toleranceSec ?? 300;
  if (Math.abs(nowSec - params.timestampSec) > tolerance) {
    return false;
  }
  const canonical = `${params.timestampSec}.${params.messageId}.${params.fromAddress}.${params.toAddress}.${params.inReplyToThreadId}`;
  return verifyHmacSha256Hex(canonical, params.signatureHex, params.secret);
}
