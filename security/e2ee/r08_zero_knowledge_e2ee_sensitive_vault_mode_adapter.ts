import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export const F18_CONTRACT = "contracts.auth.rebac.grpc.v1" as const;

export type VaultCryptoErrorCode =
  | "DECRYPTION_FAILED"
  | "AAD_MISMATCH"
  | "REBAC_DENIED"
  | "ENVELOPE_NOT_FOUND";

export class VaultCryptoError extends Error {
  public readonly code: VaultCryptoErrorCode;

  constructor(code: VaultCryptoErrorCode, message: string) {
    super(message);
    this.name = "VaultCryptoError";
    this.code = code;
  }
}

export interface SealVaultEnvelopeParams {
  tenantId: string;
  vaultKeyId: string;
  plaintext: string;
  passphrase: string;
  keyVersion: number;
}

export interface SealedVaultEnvelope {
  algorithm: "aes-256-gcm";
  ivBase64: string;
  authTagBase64: string;
  ciphertextBase64: string;
  aadSha256: string;
}

export interface UnsealVaultEnvelopeParams {
  tenantId: string;
  vaultKeyId: string;
  keyVersion: number;
  ivBase64: string;
  authTagBase64: string;
  ciphertextBase64: string;
  aadSha256: string;
  passphrase: string;
}

export interface RebacAccessDecision {
  allowed: boolean;
  latencyMs: number;
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function constantTimeStringEquals(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.length !== rightBuf.length) {
    return false;
  }
  return timingSafeEqual(leftBuf, rightBuf);
}

export function buildVaultAad(
  tenantId: string,
  vaultKeyId: string,
  keyVersion: number,
): string {
  return `${tenantId}:${vaultKeyId}:v${keyVersion}`;
}

export function deriveVaultKey(
  passphrase: string,
  tenantId: string,
  vaultKeyId: string,
): Buffer {
  const derived = hkdfSync(
    "sha256",
    Buffer.from(passphrase, "utf8"),
    Buffer.from(tenantId, "utf8"),
    Buffer.from(`r08-vault:${vaultKeyId}`, "utf8"),
    32,
  );
  return Buffer.from(derived);
}

export function sealVaultEnvelope(
  params: SealVaultEnvelopeParams,
): SealedVaultEnvelope {
  const { tenantId, vaultKeyId, plaintext, passphrase, keyVersion } = params;
  const key = deriveVaultKey(passphrase, tenantId, vaultKeyId);
  try {
    const iv = randomBytes(12);
    const aad = buildVaultAad(tenantId, vaultKeyId, keyVersion);
    const aadBuf = Buffer.from(aad, "utf8");
    const aadSha256 = sha256Hex(aadBuf);

    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aadBuf);

    const encrypted = Buffer.concat([
      cipher.update(plaintext, "utf8"),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();

    return {
      algorithm: "aes-256-gcm",
      ivBase64: iv.toString("base64"),
      authTagBase64: authTag.toString("base64"),
      ciphertextBase64: encrypted.toString("base64"),
      aadSha256,
    };
  } finally {
    key.fill(0);
  }
}

export function unsealVaultEnvelope(params: UnsealVaultEnvelopeParams): string {
  const {
    tenantId,
    vaultKeyId,
    keyVersion,
    ivBase64,
    authTagBase64,
    ciphertextBase64,
    aadSha256,
    passphrase,
  } = params;

  const aad = buildVaultAad(tenantId, vaultKeyId, keyVersion);
  const aadBuf = Buffer.from(aad, "utf8");
  const expectedAadSha256 = sha256Hex(aadBuf);

  if (!constantTimeStringEquals(expectedAadSha256, aadSha256)) {
    throw new VaultCryptoError(
      "AAD_MISMATCH",
      `AAD verification failed for vault key ${vaultKeyId} (v${keyVersion})`,
    );
  }

  const key = deriveVaultKey(passphrase, tenantId, vaultKeyId);
  try {
    const iv = Buffer.from(ivBase64, "base64");
    const authTag = Buffer.from(authTagBase64, "base64");
    const ciphertext = Buffer.from(ciphertextBase64, "base64");

    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aadBuf);
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } catch {
    throw new VaultCryptoError(
      "DECRYPTION_FAILED",
      `Failed to unseal vault envelope for key ${vaultKeyId}`,
    );
  } finally {
    key.fill(0);
  }
}

export function evaluateRebacVaultAccess(
  allowedSubjects: readonly string[],
  subject: string,
): RebacAccessDecision {
  const startNs = process.hrtime.bigint();
  let allowed = false;

  for (let i = 0; i < allowedSubjects.length; i += 1) {
    const rule = allowedSubjects[i];
    if (constantTimeStringEquals(rule, subject)) {
      allowed = true;
      break;
    }
    if (rule === "*") {
      allowed = true;
      break;
    }
    if (rule.endsWith(":*")) {
      const prefix = rule.slice(0, -1);
      if (subject.startsWith(prefix)) {
        allowed = true;
        break;
      }
    }
  }

  const elapsedNs = process.hrtime.bigint() - startNs;
  const latencyMs = Number(elapsedNs) / 1_000_000;
  return { allowed, latencyMs };
}
