import crypto from "node:crypto";

export type ProdRole = "viewer" | "editor" | "admin" | "owner";

const ROLE_WEIGHT: Record<ProdRole, number> = {
  viewer: 1,
  editor: 2,
  admin: 3,
  owner: 4,
};

export interface VerifiedPrincipal {
  actorId: string;
  tenantId: string;
  roles: readonly ProdRole[];
  authMethod: "api_key" | "bearer_hmac";
  keyId?: string;
}

export interface ApiKeyLookupRecord {
  keyId: string;
  tenantId: string;
  actorId: string;
  roles: readonly ProdRole[];
  revokedAt: number | null;
  expiresAt: number | null;
}

export interface ApiKeyLookupRepository {
  findActiveByKeyHash(
    keyHashHex: string,
  ): Promise<ApiKeyLookupRecord | null> | ApiKeyLookupRecord | null;
}

export interface AuthGuardConfig {
  apiKeyRepo: ApiKeyLookupRepository;
  signingSecret?: string;
  nowMs?: () => number;
}

export interface AuthRequestLike {
  headers: Record<string, string | string[] | undefined>;
}

export type AuthFailureCode =
  | "UNAUTHENTICATED"
  | "SPOOFED_IDENTITY_HEADER"
  | "TENANT_MISMATCH"
  | "FORBIDDEN_ROLE"
  | "AUTH_CONFIG_INVALID";

export interface AuthErrorResponse {
  ok: false;
  status: 401 | 403 | 500;
  code: AuthFailureCode;
  message: string;
  headers: Record<string, string>;
}

export interface AuthSuccessResponse {
  ok: true;
  principal: VerifiedPrincipal;
  headers: Record<string, string>;
}

export type AuthGuardResult = AuthSuccessResponse | AuthErrorResponse;

const SPOOFABLE_HEADERS = [
  "x-tenant-id",
  "x-actor-id",
  "x-actor-roles",
  "x-actor-permissions",
] as const;

const MIN_SECRET_LENGTH = 32;

const NO_STORE_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
};

function normalizeHeaders(
  raw: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    const val = Array.isArray(v) ? v[0] : v;
    if (typeof val === "string") {
      out[k.toLowerCase()] = val.trim();
    }
  }
  return out;
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function getValidatedSecret(explicitSecret?: string): string | null {
  const candidate =
    explicitSecret ?? process.env.WEBSITE_BUILDER_AUTH_SECRET ?? "";
  if (
    typeof candidate !== "string" ||
    candidate.trim().length < MIN_SECRET_LENGTH
  ) {
    return null;
  }
  return candidate.trim();
}

export interface BearerTokenPayload {
  sub: string;
  tid: string;
  roles: ProdRole[];
  exp: number;
  iat: number;
}

export function signBearerToken(
  payload: BearerTokenPayload,
  secret: string,
): string {
  if (secret.trim().length < MIN_SECRET_LENGTH) {
    throw new Error("Signing secret must be at least 32 characters.");
  }
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sig = crypto
    .createHmac("sha256", secret)
    .update(encodedPayload, "utf8")
    .digest("base64url");
  return `${encodedPayload}.${sig}`;
}

export function verifyBearerToken(
  token: string,
  secret: string,
  nowMs: number,
): VerifiedPrincipal | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig) return null;

  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(encodedPayload, "utf8")
    .digest("base64url");

  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    ) as Partial<BearerTokenPayload>;
    if (
      typeof parsed.sub !== "string" ||
      parsed.sub.length === 0 ||
      typeof parsed.tid !== "string" ||
      parsed.tid.length === 0 ||
      !Array.isArray(parsed.roles) ||
      parsed.roles.length === 0 ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }
    if (parsed.exp * 1000 <= nowMs) {
      return null;
    }
    const validRoles = parsed.roles.filter(
      (r): r is ProdRole =>
        typeof r === "string" && Object.hasOwn(ROLE_WEIGHT, r),
    );
    if (validRoles.length !== parsed.roles.length) {
      return null;
    }
    return {
      actorId: parsed.sub,
      tenantId: parsed.tid,
      roles: validRoles,
      authMethod: "bearer_hmac",
    };
  } catch {
    return null;
  }
}

export function hasRequiredRole(
  principal: VerifiedPrincipal,
  requiredRole: ProdRole,
): boolean {
  const needed = ROLE_WEIGHT[requiredRole];
  return principal.roles.some((role) => (ROLE_WEIGHT[role] ?? 0) >= needed);
}

export async function authenticateAndAuthorize(
  req: AuthRequestLike,
  config: AuthGuardConfig,
  options?: {
    requiredRole?: ProdRole;
    resourceTenantId?: string;
  },
): Promise<AuthGuardResult> {
  const headers = normalizeHeaders(req.headers);
  const nowMs = config.nowMs ? config.nowMs() : Date.now();

  // Fail closed on any attempt to inject spoofable identity/role headers
  for (const forbidden of SPOOFABLE_HEADERS) {
    if (forbidden in headers && headers[forbidden].length > 0) {
      return {
        ok: false,
        status: 401,
        code: "SPOOFED_IDENTITY_HEADER",
        message: `Header "${forbidden}" is forbidden; supply verified credentials instead.`,
        headers: { ...NO_STORE_HEADERS },
      };
    }
  }

  let principal: VerifiedPrincipal | null = null;
  const apiKey = headers["x-api-key"];
  const authHeader = headers["authorization"];

  if (apiKey && apiKey.length > 0) {
    const keyHash = sha256Hex(apiKey);
    const record = await config.apiKeyRepo.findActiveByKeyHash(keyHash);
    if (
      record &&
      record.revokedAt === null &&
      (record.expiresAt === null || record.expiresAt > nowMs) &&
      record.roles.length > 0 &&
      record.roles.every(
        (r) => typeof r === "string" && Object.hasOwn(ROLE_WEIGHT, r),
      )
    ) {
      principal = {
        actorId: record.actorId,
        tenantId: record.tenantId,
        roles: record.roles,
        authMethod: "api_key",
        keyId: record.keyId,
      };
    }
  } else if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const secret = getValidatedSecret(config.signingSecret);
    if (!secret) {
      return {
        ok: false,
        status: 500,
        code: "AUTH_CONFIG_INVALID",
        message: "Server authentication signing secret is not configured.",
        headers: { ...NO_STORE_HEADERS },
      };
    }
    const token = authHeader.slice(7).trim();
    principal = verifyBearerToken(token, secret, nowMs);
  }

  if (!principal) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHENTICATED",
      message: "Valid API key or Bearer token is required.",
      headers: { ...NO_STORE_HEADERS },
    };
  }

  if (
    options?.resourceTenantId &&
    options.resourceTenantId !== principal.tenantId
  ) {
    return {
      ok: false,
      status: 403,
      code: "TENANT_MISMATCH",
      message: "Authenticated tenant does not own the requested resource.",
      headers: { ...NO_STORE_HEADERS },
    };
  }

  if (
    options?.requiredRole &&
    !hasRequiredRole(principal, options.requiredRole)
  ) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_ROLE",
      message: `Role "${options.requiredRole}" or higher is required.`,
      headers: { ...NO_STORE_HEADERS },
    };
  }

  return {
    ok: true,
    principal,
    headers: { ...NO_STORE_HEADERS },
  };
}
