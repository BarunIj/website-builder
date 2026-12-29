import { websiteBuilderCustomDomainF69 } from "../../src/db/prod_schema";
import {
  DrizzleDomainVerificationRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type DomainVerificationRow,
  type FeatureRecord,
  type FeatureStateTable,
  OptimisticLockError,
  type ProdDb,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import {
  TenantCircuitBreaker,
  sha256Checksum,
} from "../../src/server/prod/runtime_primitives";
import {
  CreateCustomDomainSchema,
  type CustomDomainPayload,
  DEFAULT_CACHE_CONTROL_HEADER,
  type DnsRegistrar,
  type DnsVerificationRecord,
  type EdgeCacheHeaders,
  FEATURE_ID_F69,
  UpdateCustomDomainSchema,
  VerifyCustomDomainSchema,
} from "./custom_domain_contracts";

export { OptimisticLockError };

export class CustomDomainError extends Error {
  constructor(
    public readonly code:
      | "NOT_FOUND"
      | "CIRCUIT_OPEN"
      | "DNS_PROVIDER_ERROR"
      | "VALIDATION_ERROR",
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "CustomDomainError";
  }
}

export interface VerifyCustomDomainResult {
  domain: FeatureRecord<CustomDomainPayload>;
  verification: DomainVerificationRow;
  dnsVerified: boolean;
  tlsVersion: "TLSv1.3" | "TLS_PENDING";
  edgeCacheEnabled: boolean;
  edgeCacheHeaders: EdgeCacheHeaders;
  dnsRecords: DnsVerificationRecord[];
  guidedSteps: string[];
  verifySha256: string;
}

function buildEdgeCacheHeaders(cacheControlHeader: string): EdgeCacheHeaders {
  return {
    cacheControl: cacheControlHeader,
    cdnCacheControl: cacheControlHeader,
    strictTransportSecurity: "max-age=63072000; includeSubDomains; preload",
    xContentTypeOptions: "nosniff",
    xEdgeCacheWiring: "enabled",
  };
}

function buildDnsVerificationRecords(
  hostname: string,
  targetCname: string,
  verificationToken: string,
): DnsVerificationRecord[] {
  const txtHost = `_wb-verify.${hostname}`;
  return [
    {
      type: "CNAME",
      host: hostname,
      value: targetCname,
      ttlSeconds: 300,
      purpose: "Route custom domain traffic to the edge CDN.",
    },
    {
      type: "TXT",
      host: txtHost,
      value: verificationToken,
      ttlSeconds: 300,
      purpose: "Prove domain ownership and authorize Auto TLS 1.3 issuance.",
    },
  ];
}

function buildRegistrarGuidedSteps(
  registrar: DnsRegistrar,
  hostname: string,
  records: readonly DnsVerificationRecord[],
): string[] {
  const cname = records.find((r) => r.type === "CNAME")!;
  const txt = records.find((r) => r.type === "TXT")!;

  const registrarHint: Record<DnsRegistrar, string> = {
    cloudflare:
      "In Cloudflare DNS, set Proxy Status to 'DNS only' (grey cloud) until initial TLS 1.3 verification completes.",
    godaddy:
      "In GoDaddy DNS, enter only the subdomain/label (or '@' for apex) in the Host field—do not append the root domain twice.",
    namecheap:
      "In Namecheap Advanced DNS, remove any conflicting URL Redirect or Parking records before adding the CNAME record.",
    route53:
      "In AWS Route 53, ensure the CNAME value has no conflicting A/AAAA alias at the same record name; for apex domains enable ALIAS.",
    google_domains:
      "In Google/Squarespace Domains DNS, omit the trailing domain suffix from the Host name field and keep TTL at 300 seconds.",
    generic:
      "At your DNS registrar, verify there are no conflicting A, AAAA, or CAA records blocking automated TLS 1.3 issuance.",
  };

  return [
    `Add a CNAME record pointing "${cname.host}" to "${cname.value}" (TTL ${cname.ttlSeconds}s).`,
    `Add a TXT record at "${txt.host}" with exact value "${txt.value}" (TTL ${txt.ttlSeconds}s).`,
    registrarHint[registrar],
    `Allow DNS propagation (typically 1–15 minutes) and re-run verification for "${hostname}".`,
  ];
}

export class CustomDomainService {
  private readonly stateRepo: DrizzleFeatureStateRepository;
  private readonly verificationRepo: DrizzleDomainVerificationRepository;
  private readonly ledgerRepo: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.stateRepo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderCustomDomainF69 as unknown as FeatureStateTable,
    );
    this.verificationRepo = new DrizzleDomainVerificationRepository(db);
    this.ledgerRepo = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  private assertCircuitClosed(tenantId: string): void {
    if (this.breaker.isOpen(tenantId)) {
      throw new CustomDomainError(
        "CIRCUIT_OPEN",
        503,
        `Circuit breaker is open for tenant ${tenantId}. Please retry after cooldown.`,
      );
    }
  }

  createDomain(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
  ): { record: FeatureRecord<CustomDomainPayload>; replayed: boolean } {
    const startMs = this.nowMs();
    this.assertCircuitClosed(tenantId);

    const input = CreateCustomDomainSchema.parse(rawInput);
    const verificationToken = `wb-verify=${sha256Checksum({
      tenantId,
      hostname: input.hostname,
      idempotencyKey: input.idempotencyKey,
    }).slice(0, 32)}`;
    const dnsRecords = buildDnsVerificationRecords(
      input.hostname,
      input.targetCname,
      verificationToken,
    );
    const edgeCacheHeaders = buildEdgeCacheHeaders(input.cacheControlHeader);

    const payload: CustomDomainPayload = {
      name: input.name,
      hostname: input.hostname,
      targetCname: input.targetCname,
      registrar: input.registrar,
      verificationToken,
      dnsRecords,
      dnsVerified: false,
      tlsVersion: "TLS_PENDING",
      autoTlsEnabled: true,
      edgeCacheEnabled: input.edgeCacheEnabled,
      edgeCacheHeaders,
      guidedSteps: buildRegistrarGuidedSteps(
        input.registrar,
        input.hostname,
        dnsRecords,
      ),
      lastVerifySha256: null,
      lastVerifiedAt: null,
    };

    const { row, deduplicated } = this.stateRepo.create({
      tenantId,
      idempotencyKey: input.idempotencyKey,
      status: "pending_dns",
      payload,
      nowMs: startMs,
    });

    this.breaker.recordSuccess(tenantId);
    this.ledgerRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID_F69,
      operation: "create_domain",
      units: deduplicated ? 0 : 1,
      latencyMs: Math.max(0, this.nowMs() - startMs),
      statusCode: deduplicated ? 200 : 201,
      nowMs: this.nowMs(),
    });

    return {
      record: toFeatureRecord<CustomDomainPayload>(row),
      replayed: deduplicated,
    };
  }

  getDomain(
    tenantId: string,
    id: string,
  ): FeatureRecord<CustomDomainPayload> | null {
    const row = this.stateRepo.findById(tenantId, id);
    return row ? toFeatureRecord<CustomDomainPayload>(row) : null;
  }

  listDomains(
    tenantId: string,
    limit = 50,
  ): FeatureRecord<CustomDomainPayload>[] {
    return this.stateRepo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<CustomDomainPayload>(row));
  }

  updateDomain(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): FeatureRecord<CustomDomainPayload> {
    const startMs = this.nowMs();
    const input = UpdateCustomDomainSchema.parse(rawInput);

    const existing = this.getDomain(tenantId, id);
    if (!existing) {
      throw new CustomDomainError(
        "NOT_FOUND",
        404,
        `Custom domain ${id} not found for tenant ${tenantId}.`,
      );
    }

    const nextTargetCname = input.targetCname ?? existing.payload.targetCname;
    const nextRegistrar = input.registrar ?? existing.payload.registrar;
    const nextCacheControl =
      input.cacheControlHeader ??
      existing.payload.edgeCacheHeaders.cacheControl ??
      DEFAULT_CACHE_CONTROL_HEADER;
    const nextDnsRecords = buildDnsVerificationRecords(
      existing.payload.hostname,
      nextTargetCname,
      existing.payload.verificationToken,
    );

    const nextPayload: CustomDomainPayload = {
      ...existing.payload,
      name: input.name ?? existing.payload.name,
      targetCname: nextTargetCname,
      registrar: nextRegistrar,
      edgeCacheEnabled:
        input.edgeCacheEnabled ?? existing.payload.edgeCacheEnabled,
      edgeCacheHeaders: buildEdgeCacheHeaders(nextCacheControl),
      dnsRecords: nextDnsRecords,
      guidedSteps: existing.payload.dnsVerified
        ? []
        : buildRegistrarGuidedSteps(
            nextRegistrar,
            existing.payload.hostname,
            nextDnsRecords,
          ),
    };

    const updated = this.stateRepo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status ?? existing.status,
      payload: nextPayload,
      nowMs: startMs,
    });

    if (!updated) {
      throw new CustomDomainError(
        "NOT_FOUND",
        404,
        `Custom domain ${id} not found for tenant ${tenantId}.`,
      );
    }

    this.ledgerRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID_F69,
      operation: "update_domain",
      units: 1,
      latencyMs: Math.max(0, this.nowMs() - startMs),
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return toFeatureRecord<CustomDomainPayload>(updated);
  }

  deleteDomain(tenantId: string, actorId: string, id: string): boolean {
    const startMs = this.nowMs();
    const deleted = this.stateRepo.softDelete({
      tenantId,
      id,
      nowMs: startMs,
    });
    if (deleted) {
      this.ledgerRepo.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID_F69,
        operation: "delete_domain",
        units: 1,
        latencyMs: Math.max(0, this.nowMs() - startMs),
        statusCode: 200,
        nowMs: this.nowMs(),
      });
    }
    return deleted;
  }

  listVerifications(
    tenantId: string,
    domainId: string,
    limit = 200,
  ): DomainVerificationRow[] {
    return this.verificationRepo.listByDomain(tenantId, domainId, limit);
  }

  verifyDomain(
    tenantId: string,
    actorId: string,
    domainId: string,
    rawInput: unknown,
  ): VerifyCustomDomainResult {
    const startMs = this.nowMs();
    this.assertCircuitClosed(tenantId);

    const input = VerifyCustomDomainSchema.parse(rawInput);
    const existing = this.getDomain(tenantId, domainId);
    if (!existing) {
      throw new CustomDomainError(
        "NOT_FOUND",
        404,
        `Custom domain ${domainId} not found for tenant ${tenantId}.`,
      );
    }

    if (input.simulatedError) {
      this.breaker.recordFailure(tenantId);
      this.ledgerRepo.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID_F69,
        operation: "verify_domain",
        units: 1,
        latencyMs: Math.max(0, this.nowMs() - startMs),
        statusCode: 502,
        nowMs: this.nowMs(),
      });
      throw new CustomDomainError(
        "DNS_PROVIDER_ERROR",
        502,
        `DNS verification provider failed for ${existing.payload.hostname}.`,
      );
    }

    const registrar = input.registrar ?? existing.payload.registrar;
    const dnsRecords = buildDnsVerificationRecords(
      existing.payload.hostname,
      existing.payload.targetCname,
      existing.payload.verificationToken,
    );
    const cacheControl =
      input.cacheControlHeader ??
      existing.payload.edgeCacheHeaders.cacheControl ??
      DEFAULT_CACHE_CONTROL_HEADER;
    const edgeCacheHeaders = buildEdgeCacheHeaders(cacheControl);

    const dnsVerified = input.dnsRecordPresent;
    const tlsVersion: "TLSv1.3" | "TLS_PENDING" = dnsVerified
      ? "TLSv1.3"
      : "TLS_PENDING";
    const edgeCacheEnabled = dnsVerified
      ? (input.edgeCacheEnabled ?? existing.payload.edgeCacheEnabled)
      : false;
    const guidedSteps = dnsVerified
      ? []
      : buildRegistrarGuidedSteps(
          registrar,
          existing.payload.hostname,
          dnsRecords,
        );
    const nextStatus = dnsVerified ? "ssl_active" : "pending_dns";
    const verifiedAt = this.nowMs();

    const verifySha256 = sha256Checksum({
      tenantId,
      domainId,
      hostname: existing.payload.hostname,
      dnsVerified,
      tlsVersion,
      edgeCacheEnabled,
      edgeCacheHeaders,
      dnsRecords,
      verifiedAt,
    });

    const verification = this.verificationRepo.record({
      tenantId,
      domainId,
      hostname: existing.payload.hostname,
      dnsVerified,
      tlsVersion,
      edgeCacheEnabled,
      verifySha256,
      nowMs: verifiedAt,
    });

    const nextPayload: CustomDomainPayload = {
      ...existing.payload,
      registrar,
      dnsRecords,
      dnsVerified,
      tlsVersion,
      autoTlsEnabled: true,
      edgeCacheEnabled,
      edgeCacheHeaders,
      guidedSteps,
      lastVerifySha256: verifySha256,
      lastVerifiedAt: verifiedAt,
    };

    const updatedRow = this.stateRepo.updateWithOptimisticLock({
      tenantId,
      id: domainId,
      expectedVersion: existing.version,
      status: nextStatus,
      payload: nextPayload,
      nowMs: verifiedAt,
    });

    if (!updatedRow) {
      throw new CustomDomainError(
        "NOT_FOUND",
        404,
        `Custom domain ${domainId} disappeared during verification.`,
      );
    }

    this.breaker.recordSuccess(tenantId);
    this.ledgerRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID_F69,
      operation: "verify_domain",
      units: 1,
      latencyMs: Math.max(0, this.nowMs() - startMs),
      statusCode: dnsVerified ? 200 : 202,
      nowMs: this.nowMs(),
    });

    return {
      domain: toFeatureRecord<CustomDomainPayload>(updatedRow),
      verification,
      dnsVerified,
      tlsVersion,
      edgeCacheEnabled,
      edgeCacheHeaders,
      dnsRecords,
      guidedSteps,
      verifySha256,
    };
  }
}
