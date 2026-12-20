import crypto from "node:crypto";
import { websiteBuilderWcagAuditorF60 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleWcagAuditRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  toFeatureRecord,
  type WcagAuditRow,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  CreateWcagAuditorSchema,
  UpdateWcagAuditorSchema,
  RunWcagAuditSchema,
  type CreateWcagAuditorInput,
  type UpdateWcagAuditorInput,
  type RunWcagAuditInput,
  type WcagAuditorPayload,
  type WcagAutoPatch,
  type WcagAuditExecutionResult,
  type WcagLevel,
  type WcagViolation,
} from "./wcag_responsive_auditor_contracts";

export { OptimisticLockError };

export class WcagAuditorNotFoundError extends Error {
  readonly statusCode = 404;

  constructor(auditorId: string) {
    super(`WCAG auditor not found: ${auditorId}`);
    this.name = "WcagAuditorNotFoundError";
  }
}

function linearizeChannel(channel255: number): number {
  const srgb = channel255 / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

function parseHexToRelativeLuminance(hex: string): number {
  const normalized = hex.trim();
  const r = Number.parseInt(normalized.slice(1, 3), 16);
  const g = Number.parseInt(normalized.slice(3, 5), 16);
  const b = Number.parseInt(normalized.slice(5, 7), 16);
  return (
    0.2126 * linearizeChannel(r) +
    0.7152 * linearizeChannel(g) +
    0.0722 * linearizeChannel(b)
  );
}

/**
 * Computes the W3C WCAG 2.1 contrast ratio between two #RRGGBB hex colors.
 * Returns a value in [1, 21].
 */
export function computeWcagContrastRatio(fgHex: string, bgHex: string): number {
  const l1 = parseHexToRelativeLuminance(fgHex);
  const l2 = parseHexToRelativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function getContrastThreshold(level: WcagLevel, isLargeText: boolean): number {
  if (level === "AAA") {
    return isLargeText ? 4.5 : 7.0;
  }
  return isLargeText ? 3.0 : 4.5;
}

const INTERACTIVE_ARIA_TAGS = new Set(["button", "a", "input"]);

export class WcagResponsiveAuditorService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly auditRepo: DrizzleWcagAuditRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;
  private readonly nowMs: () => number;

  constructor(db: ProdDb, nowMs: () => number = () => Date.now()) {
    this.nowMs = nowMs;
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderWcagAuditorF60 as unknown as FeatureStateTable,
    );
    this.auditRepo = new DrizzleWcagAuditRepository(db);
    this.usageRepo = new DrizzleUsageLedgerRepository(db);
    this.circuitBreaker = new TenantCircuitBreaker(
      5,
      30_000,
      30_000,
      this.nowMs,
    );
  }

  createAuditor(
    tenantId: string,
    _actorId: string,
    input: CreateWcagAuditorInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<WcagAuditorPayload>; replayed: boolean } {
    const parsed = CreateWcagAuditorSchema.parse(input);
    const payload: WcagAuditorPayload = {
      name: parsed.name,
      wcagLevel: parsed.wcagLevel,
      viewports: parsed.viewports,
      maxHorizontalOverflowPx: parsed.maxHorizontalOverflowPx,
      autoGeneratePatches: parsed.autoGeneratePatches,
    };

    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: idempotencyKey ?? `f60_${crypto.randomUUID()}`,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });

    return {
      record: toFeatureRecord<WcagAuditorPayload>(row),
      replayed: deduplicated,
    };
  }

  getAuditor(
    tenantId: string,
    auditorId: string,
  ): FeatureRecord<WcagAuditorPayload> {
    const row = this.repo.findById(tenantId, auditorId);
    if (!row) {
      throw new WcagAuditorNotFoundError(auditorId);
    }
    return toFeatureRecord<WcagAuditorPayload>(row);
  }

  listAuditors(
    tenantId: string,
    limit = 50,
  ): FeatureRecord<WcagAuditorPayload>[] {
    return this.repo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<WcagAuditorPayload>(row));
  }

  updateAuditor(
    tenantId: string,
    _actorId: string,
    auditorId: string,
    input: UpdateWcagAuditorInput,
  ): FeatureRecord<WcagAuditorPayload> {
    const parsed = UpdateWcagAuditorSchema.parse(input);
    const existing = this.getAuditor(tenantId, auditorId);
    const nextPayload: WcagAuditorPayload = {
      name: parsed.name ?? existing.payload.name,
      wcagLevel: parsed.wcagLevel ?? existing.payload.wcagLevel,
      viewports: parsed.viewports ?? existing.payload.viewports,
      maxHorizontalOverflowPx:
        parsed.maxHorizontalOverflowPx ??
        existing.payload.maxHorizontalOverflowPx,
      autoGeneratePatches:
        parsed.autoGeneratePatches ?? existing.payload.autoGeneratePatches,
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id: auditorId,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: nextPayload,
      nowMs: this.nowMs(),
    });

    if (!updated) {
      throw new WcagAuditorNotFoundError(auditorId);
    }
    return toFeatureRecord<WcagAuditorPayload>(updated);
  }

  deleteAuditor(
    tenantId: string,
    _actorId: string,
    auditorId: string,
  ): boolean {
    const existing = this.repo.findById(tenantId, auditorId);
    if (!existing) {
      throw new WcagAuditorNotFoundError(auditorId);
    }
    return this.repo.softDelete({
      tenantId,
      id: auditorId,
      nowMs: this.nowMs(),
    });
  }

  runAudit(
    tenantId: string,
    actorId: string,
    auditorId: string,
    input: RunWcagAuditInput,
  ): WcagAuditExecutionResult {
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new Error("Circuit breaker open for WCAG auditor");
    }
    try {
      const startedAt = this.nowMs();
      const parsed = RunWcagAuditSchema.parse(input);
      const auditor = this.getAuditor(tenantId, auditorId);
      const { wcagLevel, maxHorizontalOverflowPx, autoGeneratePatches } =
        auditor.payload;

      let contrastFailures = 0;
      let ariaViolations = 0;
      let maxHorizontalOverflowPxFound = 0;
      const violations: WcagViolation[] = [];
      const patches: WcagAutoPatch[] = [];

      for (const el of parsed.elements) {
        const tag = el.tag.toLowerCase();

        // 1. WCAG 2.1 contrast ratio check
        const ratio = computeWcagContrastRatio(
          el.foregroundHex,
          el.backgroundHex,
        );
        const threshold = getContrastThreshold(wcagLevel, el.isLargeText);
        if (ratio < threshold) {
          contrastFailures += 1;
          violations.push({
            selector: el.selector,
            tag,
            kind: "contrast",
            message: `Contrast ratio ${ratio.toFixed(2)}:1 is below WCAG ${wcagLevel} threshold ${threshold.toFixed(1)}:1`,
            measuredValue: Number(ratio.toFixed(2)),
            thresholdValue: threshold,
          });
          if (autoGeneratePatches) {
            patches.push({
              selector: el.selector,
              patchType: "css",
              patch: "color: #111827;",
              reason: `Increase foreground contrast to meet WCAG ${wcagLevel} (${threshold.toFixed(1)}:1)`,
            });
          }
        }

        // 2. DOM bounding-box horizontal overflow check (zero VLM cost)
        const overflow = Math.max(
          0,
          Math.ceil(
            el.boundingBox.x + el.boundingBox.width - parsed.viewportWidth,
          ),
        );
        if (overflow > maxHorizontalOverflowPxFound) {
          maxHorizontalOverflowPxFound = overflow;
        }
        if (overflow > maxHorizontalOverflowPx) {
          violations.push({
            selector: el.selector,
            tag,
            kind: "overflow",
            message: `Element overflows ${parsed.viewportWidth}px viewport by ${overflow}px`,
            measuredValue: overflow,
            thresholdValue: maxHorizontalOverflowPx,
          });
          if (autoGeneratePatches) {
            patches.push({
              selector: el.selector,
              patchType: "css",
              patch: "max-width: 100%; overflow-x: hidden;",
              reason: `Prevent ${overflow}px horizontal overflow at ${parsed.viewportWidth}px viewport`,
            });
          }
        }

        // 3. ARIA / alt accessibility violations
        if (tag === "img") {
          const hasAlt =
            typeof el.altText === "string" && el.altText.trim().length > 0;
          if (!hasAlt) {
            ariaViolations += 1;
            violations.push({
              selector: el.selector,
              tag,
              kind: "alt",
              message: "Image element is missing non-empty alt text",
              measuredValue: 0,
              thresholdValue: 1,
            });
            if (autoGeneratePatches) {
              patches.push({
                selector: el.selector,
                patchType: "alt",
                patch: 'alt="Descriptive image text"',
                reason: "Provide non-empty alt text for screen readers",
              });
            }
          }
        } else if (INTERACTIVE_ARIA_TAGS.has(tag)) {
          const hasAriaLabel =
            typeof el.ariaLabel === "string" && el.ariaLabel.trim().length > 0;
          if (!hasAriaLabel) {
            ariaViolations += 1;
            violations.push({
              selector: el.selector,
              tag,
              kind: "aria",
              message: `Interactive <${tag}> element is missing non-empty aria-label`,
              measuredValue: 0,
              thresholdValue: 1,
            });
            if (autoGeneratePatches) {
              patches.push({
                selector: el.selector,
                patchType: "aria",
                patch: `aria-label="Accessible ${tag}"`,
                reason: `Provide an accessible name for <${tag}>`,
              });
            }
          }
        }
      }

      const passed =
        contrastFailures === 0 &&
        ariaViolations === 0 &&
        maxHorizontalOverflowPxFound <= maxHorizontalOverflowPx;

      const auditSha256 = crypto
        .createHash("sha256")
        .update(
          JSON.stringify({
            tenantId,
            auditorId,
            viewportWidth: parsed.viewportWidth,
            wcagLevel,
            contrastFailures,
            ariaViolations,
            horizontalOverflowPx: maxHorizontalOverflowPxFound,
            passed,
            elements: parsed.elements,
          }),
        )
        .digest("hex");

      const finishedAt = this.nowMs();
      const latencyMs = Math.max(0, finishedAt - startedAt);

      const persisted: WcagAuditRow = this.auditRepo.append({
        tenantId,
        auditorId,
        viewportWidth: parsed.viewportWidth,
        contrastFailures,
        ariaViolations,
        horizontalOverflowPx: maxHorizontalOverflowPxFound,
        wcagLevel,
        passed,
        auditSha256,
        nowMs: finishedAt,
      });

      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: "R36-F60",
        operation: "run_wcag_audit",
        units: parsed.elements.length,
        latencyMs,
        statusCode: passed ? 200 : 422,
        nowMs: finishedAt,
      });

      this.circuitBreaker.recordSuccess(tenantId);
      return {
        auditId: persisted.id,
        auditorId,
        tenantId,
        viewportWidth: parsed.viewportWidth,
        wcagLevel,
        contrastFailures,
        ariaViolations,
        horizontalOverflowPx: maxHorizontalOverflowPxFound,
        passed,
        auditSha256,
        violations,
        patches,
        latencyMs,
        createdAt: finishedAt,
      };
    } catch (err) {
      this.circuitBreaker.recordFailure(tenantId);
      throw err;
    }
  }

  listAudits(tenantId: string, auditorId: string, limit = 50): WcagAuditRow[] {
    return this.auditRepo.listByAuditor(tenantId, auditorId, limit);
  }
}
