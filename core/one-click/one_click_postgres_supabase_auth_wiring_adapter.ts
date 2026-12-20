import {
  encryptAes256Gcm,
  type EncryptedEnvelope,
  hmacSha256Hex,
  sha256Checksum,
} from "../../src/server/prod/runtime_primitives";
import type {
  OneClickWiringAuthStrategy,
  OneClickWiringCreateInput,
  OneClickWiringProvider,
} from "./one_click_postgres_supabase_auth_wiring_schema";

export const MIN_ENCRYPTION_KEY_LENGTH = 32;

export class WiringEncryptionKeyError extends Error {
  readonly code = "OWN13_INVALID_ENCRYPTION_KEY" as const;

  constructor(message: string) {
    super(message);
    this.name = "WiringEncryptionKeyError";
  }
}

export class WiringProviderUnavailableError extends Error {
  readonly code = "OWN13_WIRING_PROVIDER_UNAVAILABLE" as const;

  constructor(provider: OneClickWiringProvider, reason?: string) {
    super(
      reason
        ? `OWN13_WIRING_PROVIDER_UNAVAILABLE: ${provider} (${reason})`
        : `OWN13_WIRING_PROVIDER_UNAVAILABLE: ${provider} provider unavailable`,
    );
    this.name = "WiringProviderUnavailableError";
  }
}

export interface RlsPolicySpec {
  table: string;
  policyName: string;
  enableRlsSql: string;
  policySql: string;
}

export interface AuthScaffoldPlan {
  provider: OneClickWiringProvider;
  authStrategy: OneClickWiringAuthStrategy;
  envKeys: readonly string[];
  middlewareModules: readonly string[];
  sessionTtlSeconds: number;
  pkceRequired: boolean;
}

export interface SignedWebhookSpec {
  webhookUrl: string;
  signatureAlgorithm: "hmac-sha256";
  signatureHex: string;
  payloadChecksum: string;
}

export interface OneClickWiringPlan {
  projectName: string;
  provider: OneClickWiringProvider;
  authStrategy: OneClickWiringAuthStrategy;
  enableRls: boolean;
  tables: readonly string[];
  rlsPolicies: readonly RlsPolicySpec[];
  authScaffold: AuthScaffoldPlan;
  encryptedConnection: EncryptedEnvelope;
  connectionFingerprint: string;
  webhook?: SignedWebhookSpec;
  confidenceScore: number;
  planChecksum: string;
  degraded: boolean;
  fallbackCode?: "SES-2";
}

export interface OneClickWiringAdapterRequest {
  tenantId: string;
  input: OneClickWiringCreateInput;
}

export interface OneClickWiringAdapter {
  planAndWire(
    request: OneClickWiringAdapterRequest,
  ): Promise<OneClickWiringPlan>;
  buildFallbackPlan(request: OneClickWiringAdapterRequest): OneClickWiringPlan;
}

function sanitizeSqlIdentifier(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/^_+/, "");
  return cleaned.length > 0 ? cleaned : "app_table";
}

export function buildDeterministicRlsPolicies(
  tables: readonly string[],
  enableRls: boolean,
): RlsPolicySpec[] {
  const uniqueNormalized = Array.from(
    new Set(tables.map((t) => sanitizeSqlIdentifier(t))),
  ).sort();

  return uniqueNormalized.map((table) => {
    const policyName = `rls_tenant_isolation_${table}`;
    const enableRlsSql = enableRls
      ? `ALTER TABLE public."${table}" ENABLE ROW LEVEL SECURITY;`
      : `ALTER TABLE public."${table}" DISABLE ROW LEVEL SECURITY;`;
    const policySql = enableRls
      ? `CREATE POLICY "${policyName}" ON public."${table}" FOR ALL USING (tenant_id = current_setting('app.tenant_id', true)) WITH CHECK (tenant_id = current_setting('app.tenant_id', true));`
      : `-- RLS disabled for public."${table}" by explicit configuration`;
    return {
      table,
      policyName,
      enableRlsSql,
      policySql,
    };
  });
}

export function buildDeterministicAuthScaffold(
  provider: OneClickWiringProvider,
  authStrategy: OneClickWiringAuthStrategy,
): AuthScaffoldPlan {
  const providerEnvKeys: Record<OneClickWiringProvider, readonly string[]> = {
    postgres: ["DATABASE_URL", "PGSSLMODE", "AUTH_SESSION_SECRET"],
    supabase: [
      "SUPABASE_URL",
      "SUPABASE_ANON_KEY",
      "SUPABASE_SERVICE_ROLE_KEY",
      "DATABASE_URL",
    ],
    neon: [
      "DATABASE_URL",
      "NEON_PROJECT_ID",
      "NEON_BRANCH_ID",
      "AUTH_SESSION_SECRET",
    ],
  };

  const strategyModules: Record<OneClickWiringAuthStrategy, readonly string[]> =
    {
      email_password: [
        "auth/argon2_password_hasher",
        "auth/session_cookie_guard",
        "auth/csrf_synchronizer",
      ],
      oauth_pkce: [
        "auth/oauth_pkce_verifier",
        "auth/jwks_token_validator",
        "auth/session_cookie_guard",
      ],
      magic_link: [
        "auth/signed_magic_token",
        "auth/single_use_nonce_store",
        "auth/session_cookie_guard",
      ],
      saml_oidc: [
        "auth/saml_assertion_validator",
        "auth/oidc_discovery_client",
        "auth/tenant_sso_router",
      ],
    };

  const sessionTtlByStrategy: Record<OneClickWiringAuthStrategy, number> = {
    email_password: 86_400,
    oauth_pkce: 43_200,
    magic_link: 21_600,
    saml_oidc: 28_800,
  };

  return {
    provider,
    authStrategy,
    envKeys: providerEnvKeys[provider],
    middlewareModules: strategyModules[authStrategy],
    sessionTtlSeconds: sessionTtlByStrategy[authStrategy],
    pkceRequired: authStrategy === "oauth_pkce" || authStrategy === "saml_oidc",
  };
}

function computeConfidenceScore(
  provider: OneClickWiringProvider,
  authStrategy: OneClickWiringAuthStrategy,
  enableRls: boolean,
  tableCount: number,
  degraded: boolean,
): number {
  if (degraded) {
    return 0.45;
  }
  const providerBase: Record<OneClickWiringProvider, number> = {
    supabase: 0.94,
    neon: 0.91,
    postgres: 0.89,
  };
  const rlsBonus = enableRls ? 0.03 : -0.05;
  const strategyAdjustment = authStrategy === "saml_oidc" ? -0.02 : 0.01;
  const complexityPenalty = tableCount > 20 ? -0.03 : 0;
  const raw =
    providerBase[provider] + rlsBonus + strategyAdjustment + complexityPenalty;
  return Number(Math.max(0, Math.min(1, raw)).toFixed(4));
}

export class DefaultOneClickWiringAdapter implements OneClickWiringAdapter {
  private readonly encryptionKey?: string;

  constructor(encryptionKey?: string) {
    this.encryptionKey =
      encryptionKey ?? process.env.WEBSITE_BUILDER_AUTH_SECRET;
  }

  private resolveValidatedKey(): string {
    const key = this.encryptionKey;
    if (typeof key !== "string" || key.length < MIN_ENCRYPTION_KEY_LENGTH) {
      throw new WiringEncryptionKeyError(
        `Missing or weak encryptionKey: must be at least ${MIN_ENCRYPTION_KEY_LENGTH} characters (configure constructor encryptionKey or WEBSITE_BUILDER_AUTH_SECRET).`,
      );
    }
    return key;
  }

  private buildPlanInternal(
    request: OneClickWiringAdapterRequest,
    degraded: boolean,
  ): OneClickWiringPlan {
    const key = this.resolveValidatedKey();
    const { tenantId, input } = request;

    const rlsPolicies = buildDeterministicRlsPolicies(
      input.tables,
      input.enableRls,
    );
    const normalizedTables = rlsPolicies.map((p) => p.table);
    const authScaffold = buildDeterministicAuthScaffold(
      input.provider,
      input.authStrategy,
    );

    const encryptedConnection = encryptAes256Gcm(input.connectionUri, key);
    const connectionFingerprint = sha256Checksum(input.connectionUri);
    const confidenceScore = computeConfidenceScore(
      input.provider,
      input.authStrategy,
      input.enableRls,
      normalizedTables.length,
      degraded,
    );

    const planCore = {
      tenantId,
      projectName: input.projectName,
      provider: input.provider,
      authStrategy: input.authStrategy,
      enableRls: input.enableRls,
      tables: normalizedTables,
      rlsPolicies,
      authScaffold,
      connectionFingerprint,
      confidenceScore,
      degraded,
    };
    const planChecksum = sha256Checksum(planCore);

    let webhook: SignedWebhookSpec | undefined;
    if (input.webhookUrl) {
      const webhookPayload = JSON.stringify({
        tenantId,
        projectName: input.projectName,
        provider: input.provider,
        authStrategy: input.authStrategy,
        planChecksum,
        degraded,
      });
      webhook = {
        webhookUrl: input.webhookUrl,
        signatureAlgorithm: "hmac-sha256",
        signatureHex: hmacSha256Hex(webhookPayload, key),
        payloadChecksum: sha256Checksum(webhookPayload),
      };
    }

    return {
      projectName: input.projectName,
      provider: input.provider,
      authStrategy: input.authStrategy,
      enableRls: input.enableRls,
      tables: normalizedTables,
      rlsPolicies,
      authScaffold,
      encryptedConnection,
      connectionFingerprint,
      ...(webhook ? { webhook } : {}),
      confidenceScore,
      planChecksum,
      degraded,
      ...(degraded ? { fallbackCode: "SES-2" as const } : {}),
    };
  }

  async planAndWire(
    request: OneClickWiringAdapterRequest,
  ): Promise<OneClickWiringPlan> {
    this.resolveValidatedKey();
    if (request.input.simulateDegraded === true) {
      throw new WiringProviderUnavailableError(
        request.input.provider,
        "simulated degraded upstream wiring provider",
      );
    }
    return this.buildPlanInternal(request, false);
  }

  buildFallbackPlan(request: OneClickWiringAdapterRequest): OneClickWiringPlan {
    return this.buildPlanInternal(request, true);
  }
}
