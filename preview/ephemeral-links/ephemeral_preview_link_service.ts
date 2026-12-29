import crypto from "node:crypto";
import { websiteBuilderPreviewLinkF65 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzlePreviewAccessRepository,
  DrizzleUsageLedgerRepository,
  type FeatureStateTable,
  type PreviewAccessRow,
  type ProdDb,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  type CreatePreviewLinkInput,
  CreatePreviewLinkSchema,
  type EphemeralTokenPayload,
  FEATURE_ID_F65,
  type MintSignedTokenResult,
  type PreviewLinkPayload,
  type PreviewLinkRecord,
  type TunnelMode,
  type UpdatePreviewLinkInput,
  UpdatePreviewLinkSchema,
  type VerifyPreviewAccessInput,
  VerifyPreviewAccessSchema,
  type VerifyPreviewAccessResult,
} from "./ephemeral_preview_link_contracts";

const AES_GCM_IV_BYTES = 12;
const PASSWORD_SALT_BYTES = 16;

function hashPassword(password: string, saltHex: string): string {
  return crypto
    .createHash("sha256")
    .update(`${saltHex}:${password}`, "utf8")
    .digest("hex");
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, "utf8");
  const b = Buffer.from(bHex, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export class EphemeralPreviewLinkService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly accessRepo: DrizzlePreviewAccessRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;
  private readonly aesKey: Buffer;
  private readonly hmacKey: Buffer;
  private readonly nowMs: () => number;

  constructor(
    db: ProdDb,
    encryptionSecret?: string,
    nowMs: () => number = () => Date.now(),
  ) {
    this.nowMs = nowMs;
    const secretMaterial =
      encryptionSecret !== undefined && encryptionSecret.length > 0
        ? Buffer.from(encryptionSecret, "utf8")
        : crypto.randomBytes(32);

    this.aesKey = crypto.createHash("sha256").update(secretMaterial).digest();
    this.hmacKey = crypto
      .createHash("sha256")
      .update(Buffer.concat([Buffer.from("hmac:", "utf8"), secretMaterial]))
      .digest();

    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderPreviewLinkF65 as unknown as FeatureStateTable,
    );
    this.accessRepo = new DrizzlePreviewAccessRepository(db);
    this.usageRepo = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createLink(
    tenantId: string,
    actorId: string,
    input: CreatePreviewLinkInput,
  ): { record: PreviewLinkRecord; deduplicated: boolean } {
    const start = this.nowMs();
    const parsed = CreatePreviewLinkSchema.parse(input);
    const payload: PreviewLinkPayload = {
      name: parsed.name,
      projectId: parsed.projectId,
      tunnelMode: parsed.tunnelMode,
      ttlSeconds: parsed.ttlSeconds,
      ...(parsed.snapshotUrl ? { snapshotUrl: parsed.snapshotUrl } : {}),
      ...(parsed.notes ? { notes: parsed.notes } : {}),
    };

    if (parsed.password) {
      const salt = crypto.randomBytes(PASSWORD_SALT_BYTES).toString("hex");
      payload.passwordSalt = salt;
      payload.passwordHash = hashPassword(parsed.password, salt);
    }

    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: parsed.idempotencyKey,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID_F65,
      operation: deduplicated ? "create_link_dedup" : "create_link",
      units: deduplicated ? 0 : 1,
      latencyMs: Math.max(0, this.nowMs() - start),
      statusCode: deduplicated ? 200 : 201,
      nowMs: this.nowMs(),
    });

    return {
      record: toFeatureRecord<PreviewLinkPayload>(row),
      deduplicated,
    };
  }

  getLink(tenantId: string, linkId: string): PreviewLinkRecord | null {
    const row = this.repo.findById(tenantId, linkId);
    return row ? toFeatureRecord<PreviewLinkPayload>(row) : null;
  }

  listLinks(tenantId: string, limit = 50): PreviewLinkRecord[] {
    return this.repo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<PreviewLinkPayload>(row));
  }

  updateLink(
    tenantId: string,
    actorId: string,
    linkId: string,
    input: UpdatePreviewLinkInput,
  ): PreviewLinkRecord | null {
    const start = this.nowMs();
    const parsed = UpdatePreviewLinkSchema.parse(input);
    const existing = this.repo.findById(tenantId, linkId);
    if (!existing) {
      return null;
    }

    const currentPayload = JSON.parse(
      existing.payloadJson,
    ) as PreviewLinkPayload;
    const nextPayload: PreviewLinkPayload = {
      ...currentPayload,
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.tunnelMode !== undefined
        ? { tunnelMode: parsed.tunnelMode }
        : {}),
      ...(parsed.ttlSeconds !== undefined
        ? { ttlSeconds: parsed.ttlSeconds }
        : {}),
      ...(parsed.snapshotUrl !== undefined
        ? { snapshotUrl: parsed.snapshotUrl }
        : {}),
      ...(parsed.notes !== undefined ? { notes: parsed.notes } : {}),
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id: linkId,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status,
      payload: nextPayload,
      nowMs: this.nowMs(),
    });

    if (!updated) {
      return null;
    }

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID_F65,
      operation: "update_link",
      units: 1,
      latencyMs: Math.max(0, this.nowMs() - start),
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return toFeatureRecord<PreviewLinkPayload>(updated);
  }

  deleteLink(tenantId: string, actorId: string, linkId: string): boolean {
    const start = this.nowMs();
    const deleted = this.repo.softDelete({
      tenantId,
      id: linkId,
      nowMs: this.nowMs(),
    });

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID_F65,
      operation: "delete_link",
      units: deleted ? 1 : 0,
      latencyMs: Math.max(0, this.nowMs() - start),
      statusCode: deleted ? 200 : 404,
      nowMs: this.nowMs(),
    });

    return deleted;
  }

  listAccesses(
    tenantId: string,
    linkId: string,
    limit = 200,
  ): PreviewAccessRow[] {
    return this.accessRepo.listByLink(tenantId, linkId, limit);
  }

  mintSignedToken(
    tenantId: string,
    actorId: string,
    linkId: string,
    password?: string,
  ): MintSignedTokenResult {
    const start = this.nowMs();
    const row = this.repo.findById(tenantId, linkId);
    if (!row) {
      throw new Error(`Preview link not found: ${linkId}`);
    }
    if (row.status !== "active") {
      throw new Error(`Preview link is not active: ${row.status}`);
    }

    const currentPayload = JSON.parse(row.payloadJson) as PreviewLinkPayload;
    const now = this.nowMs();
    const expiresAtMs = now + currentPayload.ttlSeconds * 1000;

    const tokenPayload: EphemeralTokenPayload = {
      tenantId,
      linkId,
      expMs: expiresAtMs,
    };

    const encryptedToken = this.encryptPayload(tokenPayload);
    const signature = this.signToken(encryptedToken);
    const tokenSha256 = sha256Hex(encryptedToken);

    const nextPayload: PreviewLinkPayload = {
      ...currentPayload,
      lastTokenSha256: tokenSha256,
      lastExpiresAtMs: expiresAtMs,
    };

    if (password !== undefined && password.length > 0) {
      const salt = crypto.randomBytes(PASSWORD_SALT_BYTES).toString("hex");
      nextPayload.passwordSalt = salt;
      nextPayload.passwordHash = hashPassword(password, salt);
    }

    this.repo.updateWithOptimisticLock({
      tenantId,
      id: linkId,
      expectedVersion: row.version,
      payload: nextPayload,
      nowMs: now,
    });

    const baseUrl =
      currentPayload.tunnelMode === "cf_pages_snapshot" &&
      currentPayload.snapshotUrl
        ? currentPayload.snapshotUrl
        : `https://preview.ephemeral.local/${encodeURIComponent(linkId)}`;
    const previewUrl = `${baseUrl}?token=${encodeURIComponent(encryptedToken)}&sig=${encodeURIComponent(signature)}`;

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID_F65,
      operation: "mint_signed_token",
      units: 1,
      latencyMs: Math.max(0, this.nowMs() - start),
      statusCode: 200,
      nowMs: now,
    });

    return {
      previewUrl,
      encryptedToken,
      signature,
      expiresAtMs,
      tokenSha256,
      tunnelMode: currentPayload.tunnelMode,
    };
  }

  verifyAccess(
    tenantId: string,
    linkId: string,
    input: VerifyPreviewAccessInput,
  ): VerifyPreviewAccessResult {
    const start = this.nowMs();
    const parsed = VerifyPreviewAccessSchema.parse(input);
    const now = this.nowMs();

    // Support either explicit `signature` field or packed `iv.tag.ct.sig` token format.
    let encryptedToken = parsed.token;
    let signature = parsed.signature ?? "";
    if (!signature) {
      const parts = parsed.token.split(".");
      if (parts.length === 4) {
        encryptedToken = `${parts[0]}.${parts[1]}.${parts[2]}`;
        signature = parts[3] ?? "";
      }
    }
    const tokenSha256 = sha256Hex(encryptedToken);

    const recordAttempt = (params: {
      allowed: boolean;
      reason: string;
      accessMode: TunnelMode;
      statusCode: number;
      fallbackUsed: boolean;
      expiresAtMs?: number;
      previewUrl?: string;
    }): VerifyPreviewAccessResult => {
      this.accessRepo.record({
        tenantId,
        linkId,
        accessMode: params.accessMode,
        allowed: params.allowed,
        reason: params.reason,
        tokenSha256,
        nowMs: now,
      });

      this.usageRepo.record({
        tenantId,
        actorId: "anonymous_preview_client",
        featureId: FEATURE_ID_F65,
        operation: "verify_access",
        units: 1,
        latencyMs: Math.max(0, this.nowMs() - start),
        statusCode: params.statusCode,
        nowMs: now,
      });

      return {
        allowed: params.allowed,
        reason: params.reason,
        accessMode: params.accessMode,
        linkId,
        fallbackUsed: params.fallbackUsed,
        ...(params.expiresAtMs !== undefined
          ? { expiresAtMs: params.expiresAtMs }
          : {}),
        ...(params.previewUrl ? { previewUrl: params.previewUrl } : {}),
      };
    };

    const row = this.repo.findById(tenantId, linkId);
    if (!row) {
      return recordAttempt({
        allowed: false,
        reason: "link_not_found",
        accessMode: "cloudflared_quick",
        statusCode: 404,
        fallbackUsed: false,
      });
    }

    const linkPayload = JSON.parse(row.payloadJson) as PreviewLinkPayload;
    const defaultMode: TunnelMode = linkPayload.tunnelMode;

    if (row.status !== "active") {
      return recordAttempt({
        allowed: false,
        reason: "link_inactive",
        accessMode: defaultMode,
        statusCode: 403,
        fallbackUsed: false,
      });
    }

    if (!signature) {
      this.breaker.recordFailure(tenantId);
      return recordAttempt({
        allowed: false,
        reason: "missing_signature",
        accessMode: defaultMode,
        statusCode: 401,
        fallbackUsed: false,
      });
    }

    const expectedSig = this.signToken(encryptedToken);
    if (!timingSafeHexEqual(expectedSig, signature)) {
      this.breaker.recordFailure(tenantId);
      return recordAttempt({
        allowed: false,
        reason: "invalid_signature",
        accessMode: defaultMode,
        statusCode: 401,
        fallbackUsed: false,
      });
    }

    let decrypted: EphemeralTokenPayload;
    try {
      decrypted = this.decryptPayload(encryptedToken);
    } catch {
      this.breaker.recordFailure(tenantId);
      return recordAttempt({
        allowed: false,
        reason: "decryption_failed",
        accessMode: defaultMode,
        statusCode: 401,
        fallbackUsed: false,
      });
    }

    if (decrypted.tenantId !== tenantId || decrypted.linkId !== linkId) {
      this.breaker.recordFailure(tenantId);
      return recordAttempt({
        allowed: false,
        reason: "token_scope_mismatch",
        accessMode: defaultMode,
        statusCode: 403,
        fallbackUsed: false,
      });
    }

    if (decrypted.expMs <= now) {
      return recordAttempt({
        allowed: false,
        reason: "token_expired",
        accessMode: defaultMode,
        statusCode: 401,
        fallbackUsed: false,
        expiresAtMs: decrypted.expMs,
      });
    }

    if (linkPayload.passwordHash && linkPayload.passwordSalt) {
      if (!parsed.password) {
        return recordAttempt({
          allowed: false,
          reason: "password_required",
          accessMode: defaultMode,
          statusCode: 401,
          fallbackUsed: false,
          expiresAtMs: decrypted.expMs,
        });
      }
      const candidateHash = hashPassword(
        parsed.password,
        linkPayload.passwordSalt,
      );
      if (!timingSafeHexEqual(linkPayload.passwordHash, candidateHash)) {
        return recordAttempt({
          allowed: false,
          reason: "invalid_password",
          accessMode: defaultMode,
          statusCode: 401,
          fallbackUsed: false,
          expiresAtMs: decrypted.expMs,
        });
      }
    }

    const circuitOpen = this.breaker.isOpen(tenantId);
    const shouldFallback = parsed.laptopAsleep || circuitOpen;
    const accessMode: TunnelMode = shouldFallback
      ? "cf_pages_snapshot"
      : defaultMode;
    const reason = parsed.laptopAsleep
      ? "fallback_cf_pages_laptop_asleep"
      : circuitOpen
        ? "fallback_cf_pages_circuit_open"
        : "allowed";

    if (!circuitOpen) {
      this.breaker.recordSuccess(tenantId);
    }

    const previewUrl =
      shouldFallback && linkPayload.snapshotUrl
        ? linkPayload.snapshotUrl
        : `https://preview.ephemeral.local/${encodeURIComponent(linkId)}`;

    return recordAttempt({
      allowed: true,
      reason,
      accessMode,
      statusCode: 200,
      fallbackUsed: shouldFallback,
      expiresAtMs: decrypted.expMs,
      previewUrl,
    });
  }

  private encryptPayload(payload: EphemeralTokenPayload): string {
    const iv = crypto.randomBytes(AES_GCM_IV_BYTES);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.aesKey, iv);
    const plaintext = JSON.stringify(payload);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext, "utf8"),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    return [
      iv.toString("base64url"),
      authTag.toString("base64url"),
      ciphertext.toString("base64url"),
    ].join(".");
  }

  private decryptPayload(encryptedToken: string): EphemeralTokenPayload {
    const parts = encryptedToken.split(".");
    if (parts.length !== 3) {
      throw new Error("Malformed encrypted token");
    }
    const [ivB64, tagB64, ctB64] = parts;
    const iv = Buffer.from(ivB64, "base64url");
    const authTag = Buffer.from(tagB64, "base64url");
    const ciphertext = Buffer.from(ctB64, "base64url");

    const decipher = crypto.createDecipheriv("aes-256-gcm", this.aesKey, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return JSON.parse(decrypted.toString("utf8")) as EphemeralTokenPayload;
  }

  private signToken(encryptedToken: string): string {
    return crypto
      .createHmac("sha256", this.hmacKey)
      .update(encryptedToken, "utf8")
      .digest("hex");
  }
}
