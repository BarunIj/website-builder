import crypto from "node:crypto";
import { websiteBuilderPlaywrightGuardF59 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzlePlaywrightE2eRunRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  toFeatureRecord,
  type FeatureRecord,
  type FeatureStateTable,
  type PlaywrightE2eRunRow,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  CreatePlaywrightGuardSchema,
  ExecuteE2eGuardSchema,
  UpdatePlaywrightGuardSchema,
  type PlaywrightGuardExecutionSummary,
  type PlaywrightGuardFixHint,
  type PlaywrightGuardMode,
  type PlaywrightGuardPayload,
  type PlaywrightGuardStatus,
} from "./playwright_console_guard_contracts";

export { OptimisticLockError };

export const FEATURE_ID = "R36-F59";

export class PlaywrightGuardNotFoundError extends Error {
  readonly statusCode = 404;

  constructor(guardId: string) {
    super(`Playwright guard not found: ${guardId}`);
    this.name = "PlaywrightGuardNotFoundError";
  }
}

export type PlaywrightGuardRecord = FeatureRecord<PlaywrightGuardPayload> & {
  status: PlaywrightGuardStatus;
};

export interface CreatePlaywrightGuardResult {
  record: PlaywrightGuardRecord;
  replayed: boolean;
}

function buildConsoleFixHint(
  route: string,
  actionLabel: string,
  level: "error" | "pageerror",
  message: string,
): PlaywrightGuardFixHint {
  const lower = message.toLowerCase();
  let suggestion = `Inspect the runtime handler for "${actionLabel}" on route ${route} and guard against unhandled failures.`;
  if (
    lower.includes("cannot read propert") ||
    lower.includes("undefined") ||
    lower.includes("null")
  ) {
    suggestion = `Add null/undefined guards or optional chaining before dereferencing state in "${actionLabel}" (${route}).`;
  } else if (lower.includes("hydration")) {
    suggestion = `Ensure SSR and client markup match deterministically on route ${route} before "${actionLabel}" runs.`;
  } else if (lower.includes("typeerror") || lower.includes("referenceerror")) {
    suggestion = `Fix the variable/type reference triggering ${level} during "${actionLabel}" on ${route}.`;
  }

  return {
    kind: level === "pageerror" ? "pageerror" : "console_error",
    route,
    actionLabel,
    detail: message,
    suggestion,
  };
}

function buildNetwork5xxFixHint(
  route: string,
  actionLabel: string,
  url: string,
  status: number,
): PlaywrightGuardFixHint {
  return {
    kind: "network_5xx",
    route,
    actionLabel,
    detail: `${status} ${url}`,
    suggestion: `Check the server handler backing ${url} (returned HTTP ${status} during "${actionLabel}" on ${route}), validate inputs/DB queries, and add structured error handling.`,
  };
}

function normalizeGuardRecord(
  record: FeatureRecord<PlaywrightGuardPayload>,
): PlaywrightGuardRecord {
  return {
    ...record,
    status: record.status as PlaywrightGuardStatus,
  };
}

export class PlaywrightConsoleGuardService {
  private readonly guardsRepo: DrizzleFeatureStateRepository;
  private readonly runsRepo: DrizzlePlaywrightE2eRunRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;
  private readonly nowMs: () => number;

  constructor(db: ProdDb, nowMs: () => number = () => Date.now()) {
    this.nowMs = nowMs;
    this.guardsRepo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderPlaywrightGuardF59 as unknown as FeatureStateTable,
    );
    this.runsRepo = new DrizzlePlaywrightE2eRunRepository(db);
    this.usageRepo = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createGuard(
    tenantId: string,
    _actorId: string,
    rawInput: unknown,
    idempotencyKey?: string,
  ): CreatePlaywrightGuardResult {
    const input = CreatePlaywrightGuardSchema.parse(rawInput);
    const payload: PlaywrightGuardPayload = {
      name: input.name,
      defaultMode: input.defaultMode,
      isolatedTestDbUrl: input.isolatedTestDbUrl,
      failOnConsoleError: input.failOnConsoleError,
      failOnNetwork5xx: input.failOnNetwork5xx,
      timeoutMs: input.timeoutMs,
    };

    const { row, deduplicated } = this.guardsRepo.create({
      tenantId,
      idempotencyKey: idempotencyKey ?? `f59_${crypto.randomUUID()}`,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });

    return {
      record: normalizeGuardRecord(
        toFeatureRecord<PlaywrightGuardPayload>(row),
      ),
      replayed: deduplicated,
    };
  }

  getGuard(tenantId: string, id: string): PlaywrightGuardRecord | null {
    const row = this.guardsRepo.findById(tenantId, id);
    if (!row) {
      return null;
    }
    return normalizeGuardRecord(toFeatureRecord<PlaywrightGuardPayload>(row));
  }

  listGuards(tenantId: string, limit = 50): PlaywrightGuardRecord[] {
    const rows = this.guardsRepo.listByTenant(tenantId, limit);
    return rows.map((row) =>
      normalizeGuardRecord(toFeatureRecord<PlaywrightGuardPayload>(row)),
    );
  }

  updateGuard(
    tenantId: string,
    _actorId: string,
    id: string,
    rawInput: unknown,
  ): PlaywrightGuardRecord {
    const input = UpdatePlaywrightGuardSchema.parse(rawInput);
    const existing = this.getGuard(tenantId, id);
    if (!existing) {
      throw new PlaywrightGuardNotFoundError(id);
    }

    const nextPayload: PlaywrightGuardPayload = {
      name: input.name ?? existing.payload.name,
      defaultMode: input.defaultMode ?? existing.payload.defaultMode,
      isolatedTestDbUrl:
        input.isolatedTestDbUrl ?? existing.payload.isolatedTestDbUrl,
      failOnConsoleError:
        input.failOnConsoleError ?? existing.payload.failOnConsoleError,
      failOnNetwork5xx:
        input.failOnNetwork5xx ?? existing.payload.failOnNetwork5xx,
      timeoutMs: input.timeoutMs ?? existing.payload.timeoutMs,
    };

    const updated = this.guardsRepo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status ?? existing.status,
      payload: nextPayload,
      nowMs: this.nowMs(),
    });

    if (!updated) {
      throw new PlaywrightGuardNotFoundError(id);
    }
    return normalizeGuardRecord(
      toFeatureRecord<PlaywrightGuardPayload>(updated),
    );
  }

  deleteGuard(tenantId: string, _actorId: string, id: string): boolean {
    const existing = this.getGuard(tenantId, id);
    if (!existing) {
      throw new PlaywrightGuardNotFoundError(id);
    }
    return this.guardsRepo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });
  }

  executeGuardRun(
    tenantId: string,
    actorId: string,
    guardId: string,
    rawInput: unknown,
  ): PlaywrightGuardExecutionSummary {
    const guard = this.getGuard(tenantId, guardId);
    if (!guard) {
      throw new PlaywrightGuardNotFoundError(guardId);
    }

    if (this.breaker.isOpen(tenantId)) {
      throw new Error("Circuit breaker open for Playwright E2E guard");
    }
    try {
      const start = performance.now();
      const input = ExecuteE2eGuardSchema.parse(rawInput);
      const mode: PlaywrightGuardMode = input.mode ?? guard.payload.defaultMode;

      const changedSet = new Set(input.changedRoutes);
      const scopedScenarios =
        mode === "changed_route_smoke" && changedSet.size > 0
          ? input.scenarios.filter((scenario) => changedSet.has(scenario.route))
          : input.scenarios;
      const executedScenarios =
        scopedScenarios.length > 0 ? scopedScenarios : input.scenarios;

      let consoleErrorsCaught = 0;
      let network5xxCaught = 0;
      const fixHints: PlaywrightGuardFixHint[] = [];

      for (const scenario of executedScenarios) {
        for (const event of scenario.consoleEvents) {
          if (event.level === "error" || event.level === "pageerror") {
            consoleErrorsCaught += 1;
            fixHints.push(
              buildConsoleFixHint(
                scenario.route,
                scenario.actionLabel,
                event.level,
                event.message,
              ),
            );
          }
        }

        for (const response of scenario.networkResponses) {
          if (response.status >= 500) {
            network5xxCaught += 1;
            fixHints.push(
              buildNetwork5xxFixHint(
                scenario.route,
                scenario.actionLabel,
                response.url,
                response.status,
              ),
            );
          }
        }
      }

      const passed =
        (!guard.payload.failOnConsoleError || consoleErrorsCaught === 0) &&
        (!guard.payload.failOnNetwork5xx || network5xxCaught === 0);

      const executedRoutes = [
        ...new Set(executedScenarios.map((scenario) => scenario.route)),
      ];
      const latencyMs = Math.max(0, Math.round(performance.now() - start));
      const now = this.nowMs();

      const runSha256 = crypto
        .createHash("sha256")
        .update(
          JSON.stringify({
            tenantId,
            guardId,
            mode,
            executedRoutes,
            consoleErrorsCaught,
            network5xxCaught,
            passed,
            scenarios: executedScenarios,
          }),
        )
        .digest("hex");

      const runRow = this.runsRepo.append({
        tenantId,
        guardId,
        mode,
        routesTested: executedRoutes.length,
        consoleErrorsCaught,
        network5xxCaught,
        passed,
        latencyMs,
        runSha256,
        nowMs: now,
      });

      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID,
        operation: "execute_e2e_guard",
        units: executedScenarios.length,
        latencyMs,
        statusCode: passed ? 200 : 422,
        nowMs: now,
      });

      this.breaker.recordSuccess(tenantId);
      return {
        runId: runRow.id,
        guardId,
        tenantId,
        mode,
        routesTested: executedRoutes.length,
        executedRoutes,
        consoleErrorsCaught,
        network5xxCaught,
        passed,
        latencyMs,
        runSha256,
        fixHints,
        createdAtMs: runRow.createdAt,
      };
    } catch (err) {
      this.breaker.recordFailure(tenantId);
      throw err;
    }
  }

  listRuns(
    tenantId: string,
    guardId: string,
    limit = 25,
  ): PlaywrightE2eRunRow[] {
    const guard = this.getGuard(tenantId, guardId);
    if (!guard) {
      throw new PlaywrightGuardNotFoundError(guardId);
    }
    return this.runsRepo.listByGuard(tenantId, guardId, limit);
  }
}
