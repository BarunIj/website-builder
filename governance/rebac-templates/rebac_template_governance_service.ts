import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderRebacTemplatesF74 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleGovernanceCheckRepository,
  DrizzleUsageLedgerRepository,
  type FeatureRecord,
  type FeatureStateTable,
  type GovernanceCheckRow,
  type ProdDb,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  CreateRebacTemplateSchema,
  FEATURE_ID,
  type LockedRegion,
  RebacTemplateNotFoundError,
  type RebacTemplatePayload,
  RebacTemplateValidationError,
  UpdateRebacTemplateSchema,
  type VerifyTemplateGovernanceResult,
  VerifyTemplateGovernanceSchema,
} from "./rebac_template_governance_contracts";

const AST_BYPASS_MARKERS: readonly string[] = [
  "@ts-ignore-lock",
  "@rebac-bypass",
  "// bypass-lock",
  "/* bypass-lock",
  "data-lock-bypass",
  "__BYPASS_LOCK__",
];

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function timingSafeHexEqual(expectedHex: string, actualHex: string): boolean {
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  const actualBuf = Buffer.from(actualHex, "utf8");
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

function assertUniqueRegionIds(regions: ReadonlyArray<LockedRegion>): void {
  const seen = new Set<string>();
  for (const region of regions) {
    if (seen.has(region.regionId)) {
      throw new RebacTemplateValidationError(
        `Duplicate locked regionId: ${region.regionId}`,
      );
    }
    seen.add(region.regionId);
  }
}

function computeLockedRegionHashes(
  regions: ReadonlyArray<{ regionId: string; content: string }>,
): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const region of regions) {
    hashes[region.regionId] = sha256Hex(region.content);
  }
  return hashes;
}

function computeAggregateShellHash(
  regionHashes: Record<string, string>,
): string {
  const canonical = Object.keys(regionHashes)
    .sort()
    .map((regionId) => `${regionId}:${regionHashes[regionId]}`)
    .join("|");
  return sha256Hex(canonical);
}

function detectAstBypassMarkers(content: string): string[] {
  const found: string[] = [];
  for (const marker of AST_BYPASS_MARKERS) {
    if (content.includes(marker)) {
      found.push(marker);
    }
  }
  return found;
}

export class RebacTemplateGovernanceService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly checks: DrizzleGovernanceCheckRepository;
  private readonly usage: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker = new TenantCircuitBreaker();

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderRebacTemplatesF74 as unknown as FeatureStateTable,
    );
    this.checks = new DrizzleGovernanceCheckRepository(db);
    this.usage = new DrizzleUsageLedgerRepository(db);
  }

  createTemplate(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
    idempotencyKey?: string,
  ): { record: FeatureRecord<RebacTemplatePayload>; replayed: boolean } {
    const start = performance.now();
    const parsed = CreateRebacTemplateSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new RebacTemplateValidationError(
        parsed.error.issues.map((i) => i.message).join("; "),
      );
    }

    const input = parsed.data;
    assertUniqueRegionIds(input.lockedRegions);

    const lockedRegionHashes = computeLockedRegionHashes(input.lockedRegions);
    const shellHashSha256 = computeAggregateShellHash(lockedRegionHashes);

    const payload: RebacTemplatePayload = {
      name: input.name,
      orgId: input.orgId,
      allowedRoles: [...new Set(input.allowedRoles)],
      lockedRegions: input.lockedRegions.map((region) => ({
        regionId: region.regionId,
        label: region.label,
        content: region.content,
      })),
      lockedRegionHashes,
      shellHashSha256,
      requireCiHashVerification: input.requireCiHashVerification,
    };

    const resolvedKey =
      idempotencyKey && idempotencyKey.trim().length > 0
        ? idempotencyKey.trim()
        : `rebac-tpl-${crypto.randomUUID()}`;

    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: resolvedKey,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });

    this.usage.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: "create_template",
      units: 1,
      latencyMs: Math.max(0, Math.round(performance.now() - start)),
      statusCode: deduplicated ? 200 : 201,
      nowMs: this.nowMs(),
    });

    return {
      record: toFeatureRecord<RebacTemplatePayload>(row),
      replayed: deduplicated,
    };
  }

  getTemplate(
    tenantId: string,
    id: string,
  ): FeatureRecord<RebacTemplatePayload> | null {
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      return null;
    }
    return toFeatureRecord<RebacTemplatePayload>(row);
  }

  listTemplates(
    tenantId: string,
    limit = 50,
  ): Array<FeatureRecord<RebacTemplatePayload>> {
    return this.repo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<RebacTemplatePayload>(row));
  }

  updateTemplate(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): FeatureRecord<RebacTemplatePayload> {
    const start = performance.now();
    const parsed = UpdateRebacTemplateSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new RebacTemplateValidationError(
        parsed.error.issues.map((i) => i.message).join("; "),
      );
    }

    const input = parsed.data;
    const existing = this.getTemplate(tenantId, id);
    if (!existing) {
      throw new RebacTemplateNotFoundError(id);
    }

    const nextLockedRegions =
      input.lockedRegions !== undefined
        ? input.lockedRegions.map((region) => ({
            regionId: region.regionId,
            label: region.label,
            content: region.content,
          }))
        : existing.payload.lockedRegions;

    if (input.lockedRegions !== undefined) {
      assertUniqueRegionIds(nextLockedRegions);
    }

    const lockedRegionHashes =
      input.lockedRegions !== undefined
        ? computeLockedRegionHashes(nextLockedRegions)
        : existing.payload.lockedRegionHashes;

    const shellHashSha256 =
      input.lockedRegions !== undefined
        ? computeAggregateShellHash(lockedRegionHashes)
        : existing.payload.shellHashSha256;

    const nextPayload: RebacTemplatePayload = {
      name: input.name ?? existing.payload.name,
      orgId: input.orgId ?? existing.payload.orgId,
      allowedRoles:
        input.allowedRoles !== undefined
          ? [...new Set(input.allowedRoles)]
          : existing.payload.allowedRoles,
      lockedRegions: nextLockedRegions,
      lockedRegionHashes,
      shellHashSha256,
      requireCiHashVerification:
        input.requireCiHashVerification ??
        existing.payload.requireCiHashVerification,
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status,
      payload: nextPayload,
      nowMs: this.nowMs(),
    });

    if (!updated) {
      throw new RebacTemplateNotFoundError(id);
    }

    this.usage.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: "update_template",
      units: 1,
      latencyMs: Math.max(0, Math.round(performance.now() - start)),
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return toFeatureRecord<RebacTemplatePayload>(updated);
  }

  deleteTemplate(tenantId: string, actorId: string, id: string): boolean {
    const start = performance.now();
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });

    if (deleted) {
      this.usage.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID,
        operation: "delete_template",
        units: 1,
        latencyMs: Math.max(0, Math.round(performance.now() - start)),
        statusCode: 200,
        nowMs: this.nowMs(),
      });
    }

    return deleted;
  }

  verifyGovernance(
    tenantId: string,
    actorId: string,
    templateId: string,
    rawInput: unknown,
  ): VerifyTemplateGovernanceResult {
    const start = performance.now();
    const parsed = VerifyTemplateGovernanceSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new RebacTemplateValidationError(
        parsed.error.issues.map((i) => i.message).join("; "),
      );
    }

    const input = parsed.data;
    const template = this.getTemplate(tenantId, templateId);
    if (!template) {
      throw new RebacTemplateNotFoundError(templateId);
    }

    const payload = template.payload;
    const roleAllowed = payload.allowedRoles.includes(input.actorRole);

    const submittedById = new Map<string, string>();
    const bypassMarkersSet = new Set<string>();
    for (const submitted of input.submittedRegions) {
      submittedById.set(submitted.regionId, submitted.content);
      for (const marker of detectAstBypassMarkers(submitted.content)) {
        bypassMarkersSet.add(marker);
      }
    }

    const missingRegions: string[] = [];
    const mismatchedRegions: string[] = [];
    const actualRegionHashes: Record<string, string> = {};

    for (const region of payload.lockedRegions) {
      const submittedContent = submittedById.get(region.regionId);
      if (submittedContent === undefined) {
        missingRegions.push(region.regionId);
        continue;
      }

      const submittedHash = sha256Hex(submittedContent);
      actualRegionHashes[region.regionId] = submittedHash;

      const expectedHash =
        payload.lockedRegionHashes[region.regionId] ??
        sha256Hex(region.content);

      if (!timingSafeHexEqual(expectedHash, submittedHash)) {
        mismatchedRegions.push(region.regionId);
      }
    }

    const actualShellHashSha256 = computeAggregateShellHash(actualRegionHashes);
    const bypassMarkersFound = [...bypassMarkersSet];
    const lockedShellIntact =
      missingRegions.length === 0 && mismatchedRegions.length === 0;
    const bypassAttempted =
      input.astBypassMarkerDetected || bypassMarkersFound.length > 0;
    const allowed = roleAllowed && lockedShellIntact && !bypassAttempted;

    const now = this.nowMs();
    const check = this.checks.record({
      tenantId,
      templateId,
      actorRole: input.actorRole,
      lockedShellIntact,
      bypassAttempted,
      allowed,
      shellHashSha256: actualShellHashSha256,
      nowMs: now,
    });

    if (allowed) {
      this.circuitBreaker.recordSuccess(tenantId);
    } else {
      this.circuitBreaker.recordFailure(tenantId);
    }

    const latencyMs = Math.max(0, Math.round(performance.now() - start));

    this.usage.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: "verify_governance",
      units: 1,
      latencyMs,
      statusCode: allowed ? 200 : 403,
      nowMs: now,
    });

    return {
      check,
      templateId,
      roleAllowed,
      lockedShellIntact,
      bypassAttempted,
      allowed,
      expectedShellHashSha256: payload.shellHashSha256,
      actualShellHashSha256,
      mismatchedRegions,
      missingRegions,
      bypassMarkersFound,
      latencyMs,
    };
  }

  listChecks(
    tenantId: string,
    templateId: string,
    limit = 200,
  ): GovernanceCheckRow[] {
    return this.checks.listByTemplate(tenantId, templateId, limit);
  }
}
