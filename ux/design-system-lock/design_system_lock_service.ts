import { createHash, randomUUID } from "node:crypto";
import { websiteBuilderDesignSystemLockF57 } from "../../src/db/prod_schema";
import {
  DrizzleDesignSystemAuditRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  toFeatureRecord,
  type DesignSystemAuditRow,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  CreateDesignSystemKitSchema,
  DtcgTokenTypeSchema,
  RunTokenAuditSchema,
  UpdateDesignSystemKitSchema,
  type DesignSystemAuditResult,
  type DesignSystemKitPayload,
  type DriftingImportIssue,
  type DtcgToken,
  type DtcgTokenViolation,
  type HallucinatedPropIssue,
} from "./design_system_lock_contracts";

export { OptimisticLockError };

export class DesignSystemNotFoundError extends Error {
  public readonly statusCode = 404;

  constructor(tenantId: string, id: string) {
    super(`Design system kit '${id}' not found for tenant '${tenantId}'`);
    this.name = "DesignSystemNotFoundError";
  }
}

const VALID_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const VALID_RGB_COLOR_RE = /^rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)$/;
const VALID_HSL_COLOR_RE =
  /^hsl\(\s*\d{1,3}(?:deg)?\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%\s*\)$/;

function isValidColorValue(value: string): boolean {
  const trimmed = value.trim();
  return (
    VALID_HEX_COLOR_RE.test(trimmed) ||
    VALID_RGB_COLOR_RE.test(trimmed) ||
    VALID_HSL_COLOR_RE.test(trimmed)
  );
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const entries = sortedKeys.map(
    (key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`,
  );
  return `{${entries.join(",")}}`;
}

function computeSha256(canonicalPayload: unknown): string {
  return createHash("sha256")
    .update(stableStringify(canonicalPayload))
    .digest("hex");
}

function clonePayload(payload: DesignSystemKitPayload): DesignSystemKitPayload {
  return {
    name: payload.name,
    kitPreset: payload.kitPreset,
    allowedComponents: [...payload.allowedComponents],
    componentPropSchemas: Object.fromEntries(
      Object.entries(payload.componentPropSchemas).map(([k, v]) => [k, [...v]]),
    ),
    dtcgTokens: Object.fromEntries(
      Object.entries(payload.dtcgTokens).map(([k, v]) => [
        k,
        { $value: v.$value, $type: v.$type },
      ]),
    ),
    minReusePct: payload.minReusePct,
  };
}

export class DesignSystemLockService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly auditRepo: DrizzleDesignSystemAuditRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly nowMs: () => number;

  constructor(db: ProdDb, nowMs: () => number = () => Date.now()) {
    this.nowMs = nowMs;
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderDesignSystemLockF57 as unknown as FeatureStateTable,
    );
    this.auditRepo = new DrizzleDesignSystemAuditRepository(db);
    this.usageRepo = new DrizzleUsageLedgerRepository(db);
    this.circuitBreaker = new TenantCircuitBreaker(
      5,
      30_000,
      30_000,
      this.nowMs,
    );
  }

  public createKit(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
    idempotencyKey?: string,
  ): { record: FeatureRecord<DesignSystemKitPayload>; replayed: boolean } {
    const startMs = this.nowMs();
    const parsed = CreateDesignSystemKitSchema.parse(rawInput);
    const payload: DesignSystemKitPayload = clonePayload({
      name: parsed.name,
      kitPreset: parsed.kitPreset,
      allowedComponents: parsed.allowedComponents,
      componentPropSchemas: parsed.componentPropSchemas,
      dtcgTokens: parsed.dtcgTokens,
      minReusePct: parsed.minReusePct,
    });

    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: idempotencyKey ?? `f57_${randomUUID()}`,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });

    const latencyMs = Math.max(0, this.nowMs() - startMs);
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F57",
      operation: "create_kit",
      units: 1,
      latencyMs,
      statusCode: deduplicated ? 200 : 201,
      nowMs: this.nowMs(),
    });

    return {
      record: toFeatureRecord<DesignSystemKitPayload>(row),
      replayed: deduplicated,
    };
  }

  public getKit(
    tenantId: string,
    id: string,
  ): FeatureRecord<DesignSystemKitPayload> | null {
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      return null;
    }
    return toFeatureRecord<DesignSystemKitPayload>(row);
  }

  public listKits(
    tenantId: string,
    limit = 50,
  ): FeatureRecord<DesignSystemKitPayload>[] {
    return this.repo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<DesignSystemKitPayload>(row));
  }

  public updateKit(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): FeatureRecord<DesignSystemKitPayload> {
    const startMs = this.nowMs();
    const parsed = UpdateDesignSystemKitSchema.parse(rawInput);
    const existing = this.getKit(tenantId, id);
    if (!existing) {
      throw new DesignSystemNotFoundError(tenantId, id);
    }

    const nextPayload: DesignSystemKitPayload = clonePayload({
      name: parsed.name ?? existing.payload.name,
      kitPreset: parsed.kitPreset ?? existing.payload.kitPreset,
      allowedComponents:
        parsed.allowedComponents ?? existing.payload.allowedComponents,
      componentPropSchemas:
        parsed.componentPropSchemas ?? existing.payload.componentPropSchemas,
      dtcgTokens: parsed.dtcgTokens ?? existing.payload.dtcgTokens,
      minReusePct: parsed.minReusePct ?? existing.payload.minReusePct,
    });

    const updatedRow = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: nextPayload,
      nowMs: this.nowMs(),
    });

    if (!updatedRow) {
      throw new DesignSystemNotFoundError(tenantId, id);
    }

    const latencyMs = Math.max(0, this.nowMs() - startMs);
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F57",
      operation: "update_kit",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return toFeatureRecord<DesignSystemKitPayload>(updatedRow);
  }

  public deleteKit(tenantId: string, actorId: string, id: string): boolean {
    const startMs = this.nowMs();
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });
    const latencyMs = Math.max(0, this.nowMs() - startMs);

    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F57",
      operation: "delete_kit",
      units: 1,
      latencyMs,
      statusCode: deleted ? 200 : 404,
      nowMs: this.nowMs(),
    });

    return deleted;
  }

  public auditDesignSystem(
    tenantId: string,
    actorId: string,
    kitId: string,
    rawInput: unknown,
  ): DesignSystemAuditResult {
    const startMs = this.nowMs();
    const parsed = RunTokenAuditSchema.parse(rawInput);

    const kit = this.getKit(tenantId, kitId);
    if (!kit) {
      throw new DesignSystemNotFoundError(tenantId, kitId);
    }

    this.circuitBreaker.recordSuccess(tenantId);

    const allowedSet = new Set(kit.payload.allowedComponents);
    const driftingImports: DriftingImportIssue[] = [];
    const hallucinatedProps: HallucinatedPropIssue[] = [];
    let reusedAllowedCount = 0;

    for (const imp of parsed.imports) {
      if (allowedSet.has(imp.componentName)) {
        reusedAllowedCount += 1;
      } else {
        driftingImports.push({
          componentName: imp.componentName,
          sourceModule: imp.sourceModule,
          reason: `Component '${imp.componentName}' is not in the locked allowlist for kit preset '${kit.payload.kitPreset}'`,
        });
      }

      if (parsed.strictTscPropCheck) {
        const schemaProps = kit.payload.componentPropSchemas[imp.componentName];
        if (schemaProps) {
          const allowedPropsSet = new Set(schemaProps);
          for (const propName of imp.propsUsed) {
            if (!allowedPropsSet.has(propName)) {
              hallucinatedProps.push({
                componentName: imp.componentName,
                sourceModule: imp.sourceModule,
                propName,
                allowedProps: [...schemaProps],
              });
            }
          }
        }
      }
    }

    const totalImports = parsed.imports.length;
    const componentReusePct = Math.round(
      (reusedAllowedCount / totalImports) * 100,
    );

    const mergedTokens: Record<string, { $value: string; $type: string }> = {
      ...Object.fromEntries(
        Object.entries(kit.payload.dtcgTokens).map(
          ([name, token]: [string, DtcgToken]) => [
            name,
            { $value: token.$value, $type: token.$type },
          ],
        ),
      ),
      ...parsed.dtcgOverrides,
    };

    const dtcgViolations: DtcgTokenViolation[] = [];
    for (const [tokenName, token] of Object.entries(mergedTokens)) {
      const valueTrimmed = token.$value.trim();
      const typeCheck = DtcgTokenTypeSchema.safeParse(token.$type);

      if (valueTrimmed.length === 0) {
        dtcgViolations.push({
          tokenName,
          reason: "DTCG token $value must be a non-empty string",
          value: token.$value,
          type: token.$type,
        });
      }

      if (!typeCheck.success) {
        dtcgViolations.push({
          tokenName,
          reason: `Invalid DTCG token $type '${token.$type}'`,
          value: token.$value,
          type: token.$type,
        });
      } else if (
        typeCheck.data === "color" &&
        !isValidColorValue(valueTrimmed)
      ) {
        dtcgViolations.push({
          tokenName,
          reason: `Invalid color value '${token.$value}'; expected #RGB, #RRGGBB, rgb(), or hsl()`,
          value: token.$value,
          type: token.$type,
        });
      }
    }

    const passed =
      componentReusePct >= kit.payload.minReusePct &&
      hallucinatedProps.length === 0 &&
      dtcgViolations.length === 0;

    const auditSha256 = computeSha256({
      tenantId,
      kitId,
      kitPreset: kit.payload.kitPreset,
      componentReusePct,
      minReusePct: kit.payload.minReusePct,
      driftingImports,
      hallucinatedProps,
      dtcgViolations,
      passed,
      imports: parsed.imports,
    });

    const now = this.nowMs();
    const auditRow = this.auditRepo.append({
      tenantId,
      kitId,
      kitPreset: kit.payload.kitPreset,
      componentReusePct,
      hallucinatedPropsCount: hallucinatedProps.length,
      dtcgViolationsCount: dtcgViolations.length,
      passed,
      auditSha256,
      nowMs: now,
    });

    const latencyMs = Math.max(0, this.nowMs() - startMs);
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: "R36-F57",
      operation: "audit_design_system",
      units: parsed.imports.length,
      latencyMs,
      statusCode: passed ? 200 : 422,
      nowMs: this.nowMs(),
    });

    return {
      auditId: auditRow.id,
      tenantId,
      kitId,
      kitPreset: kit.payload.kitPreset,
      totalImports,
      reusedAllowedCount,
      componentReusePct,
      minReusePct: kit.payload.minReusePct,
      driftingImports,
      hallucinatedProps,
      dtcgViolations,
      passed,
      auditSha256,
      createdAtMs: auditRow.createdAt,
    };
  }

  public listAudits(
    tenantId: string,
    kitId: string,
    limit = 50,
  ): DesignSystemAuditRow[] {
    return this.auditRepo.listByKit(tenantId, kitId, limit);
  }
}
