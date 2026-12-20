import crypto from "node:crypto";
import { websiteBuilderNlDbAdminF64 } from "../../src/db/prod_schema";
import {
  type AdminQueryRow,
  DrizzleAdminQueryRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  type AdminDrawerPayload,
  type CompiledSqlQuery,
  type CreateAdminDrawerInput,
  CreateAdminDrawerSchema,
  type ExecuteNlQueryInput,
  ExecuteNlQuerySchema,
  SQL_IDENTIFIER_REGEX,
  type SqlScalar,
  type UpdateAdminDrawerInput,
  UpdateAdminDrawerSchema,
} from "./nl_db_admin_contracts";

export const NL_DB_ADMIN_FEATURE_ID = "R36-F64";

const FORBIDDEN_SQL_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> =
  [
    { label: "semicolon", regex: /;/ },
    { label: "line comment (--)", regex: /--/ },
    { label: "block comment (/*)", regex: /\/\*/ },
    { label: "DROP TABLE", regex: /\bdrop\s+table\b/i },
    { label: "ALTER TABLE", regex: /\balter\s+table\b/i },
    { label: "TRUNCATE", regex: /\btruncate\b/i },
    { label: "UNION SELECT", regex: /\bunion\s+select\b/i },
  ];

export class NlDbSecurityError extends Error {
  readonly code = "NL_DB_SECURITY_VIOLATION";
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "NlDbSecurityError";
  }
}

export class NlDbProdLockError extends Error {
  readonly code = "NL_DB_PROD_LOCK";
  readonly statusCode = 403;

  constructor(message: string) {
    super(message);
    this.name = "NlDbProdLockError";
  }
}

export class NlDbCircuitOpenError extends Error {
  readonly code = "NL_DB_CIRCUIT_OPEN";
  readonly statusCode = 503;

  constructor(tenantId: string) {
    super(`Circuit breaker open for tenant ${tenantId}.`);
    this.name = "NlDbCircuitOpenError";
  }
}

export class NlDbNotFoundError extends Error {
  readonly code = "NL_DB_NOT_FOUND";
  readonly statusCode = 404;

  constructor(drawerId: string) {
    super(`Admin drawer not found: ${drawerId}`);
    this.name = "NlDbNotFoundError";
  }
}

export interface ExecuteQueryOutcome extends CompiledSqlQuery {
  drawerId: string;
  targetTable: string;
  operation: ExecuteNlQueryInput["operation"];
  querySha256: string;
  rowsAffected: number;
  latencyMs: number;
  queryRecord: AdminQueryRow;
}

function assertSafeIdentifier(identifier: string, label: string): void {
  if (!SQL_IDENTIFIER_REGEX.test(identifier)) {
    throw new NlDbSecurityError(
      `Invalid SQL identifier for ${label}: "${identifier}".`,
    );
  }
}

function assertSafeNaturalQuery(naturalQuery: string): void {
  for (const rule of FORBIDDEN_SQL_PATTERNS) {
    if (rule.regex.test(naturalQuery)) {
      throw new NlDbSecurityError(
        `Forbidden SQL pattern detected in naturalQuery: ${rule.label}.`,
      );
    }
  }
}

function compileParameterizedSql(params: {
  targetTable: string;
  operation: ExecuteNlQueryInput["operation"];
  filters: Record<string, SqlScalar>;
  values?: Record<string, SqlScalar>;
  limit: number;
}): CompiledSqlQuery {
  const { targetTable, operation, filters, values, limit } = params;
  const boundParams: SqlScalar[] = [];

  const filterKeys = Object.keys(filters).sort();
  const buildWhereClause = (): string => {
    if (filterKeys.length === 0) {
      return "";
    }
    const predicates = filterKeys.map((key) => {
      boundParams.push(filters[key]);
      return `${key} = ?`;
    });
    return ` WHERE ${predicates.join(" AND ")}`;
  };

  if (operation === "select") {
    const whereClause = buildWhereClause();
    boundParams.push(limit);
    return {
      sql: `SELECT * FROM ${targetTable}${whereClause} LIMIT ?`,
      params: boundParams,
      parameterized: true,
    };
  }

  if (operation === "insert") {
    const valueEntries = Object.entries(values ?? {}).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    if (valueEntries.length === 0) {
      throw new NlDbSecurityError(
        "INSERT operation requires at least one column in values.",
      );
    }
    const columns = valueEntries.map(([col]) => col);
    const placeholders = valueEntries.map(([, val]) => {
      boundParams.push(val);
      return "?";
    });
    return {
      sql: `INSERT INTO ${targetTable} (${columns.join(", ")}) VALUES (${placeholders.join(", ")})`,
      params: boundParams,
      parameterized: true,
    };
  }

  if (operation === "update") {
    const valueEntries = Object.entries(values ?? {}).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    if (valueEntries.length === 0) {
      throw new NlDbSecurityError(
        "UPDATE operation requires at least one column in values.",
      );
    }
    const assignments = valueEntries.map(([col, val]) => {
      boundParams.push(val);
      return `${col} = ?`;
    });
    const whereClause = buildWhereClause();
    return {
      sql: `UPDATE ${targetTable} SET ${assignments.join(", ")}${whereClause}`,
      params: boundParams,
      parameterized: true,
    };
  }

  const whereClause = buildWhereClause();
  return {
    sql: `DELETE FROM ${targetTable}${whereClause}`,
    params: boundParams,
    parameterized: true,
  };
}

export class NlDbAdminService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly queryRepo: DrizzleAdminQueryRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly circuitBreaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderNlDbAdminF64 as unknown as FeatureStateTable,
    );
    this.queryRepo = new DrizzleAdminQueryRepository(db);
    this.usageRepo = new DrizzleUsageLedgerRepository(db);
    this.circuitBreaker = new TenantCircuitBreaker(
      5,
      30_000,
      30_000,
      this.nowMs,
    );
  }

  createDrawer(
    tenantId: string,
    actorId: string,
    rawInput: CreateAdminDrawerInput,
  ): { record: FeatureRecord<AdminDrawerPayload>; deduplicated: boolean } {
    const started = performance.now();
    const input = CreateAdminDrawerSchema.parse(rawInput);
    const payload: AdminDrawerPayload = {
      name: input.name,
      allowedTables: Array.from(new Set(input.allowedTables)),
      environment: input.environment,
      ...(input.description !== undefined
        ? { description: input.description }
        : {}),
      maxLimit: input.maxLimit,
      readOnly: input.readOnly,
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    };

    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: input.idempotencyKey,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });

    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: NL_DB_ADMIN_FEATURE_ID,
      operation: "drawer.create",
      units: 1,
      latencyMs,
      statusCode: deduplicated ? 200 : 201,
      nowMs: this.nowMs(),
    });

    return {
      record: toFeatureRecord<AdminDrawerPayload>(row),
      deduplicated,
    };
  }

  getDrawer(
    tenantId: string,
    drawerId: string,
  ): FeatureRecord<AdminDrawerPayload> | null {
    const row = this.repo.findById(tenantId, drawerId);
    return row ? toFeatureRecord<AdminDrawerPayload>(row) : null;
  }

  listDrawers(
    tenantId: string,
    limit = 50,
  ): FeatureRecord<AdminDrawerPayload>[] {
    return this.repo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<AdminDrawerPayload>(row));
  }

  updateDrawer(
    tenantId: string,
    actorId: string,
    drawerId: string,
    rawInput: UpdateAdminDrawerInput,
  ): FeatureRecord<AdminDrawerPayload> | null {
    const started = performance.now();
    const input = UpdateAdminDrawerSchema.parse(rawInput);
    const existing = this.repo.findById(tenantId, drawerId);
    if (!existing) {
      return null;
    }

    const currentPayload = JSON.parse(
      existing.payloadJson,
    ) as AdminDrawerPayload;
    const nextPayload: AdminDrawerPayload = {
      ...currentPayload,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.allowedTables !== undefined
        ? { allowedTables: Array.from(new Set(input.allowedTables)) }
        : {}),
      ...(input.environment !== undefined
        ? { environment: input.environment }
        : {}),
      ...(input.description !== undefined
        ? { description: input.description }
        : {}),
      ...(input.maxLimit !== undefined ? { maxLimit: input.maxLimit } : {}),
      ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id: drawerId,
      expectedVersion: input.expectedVersion,
      status: input.status,
      payload: nextPayload,
      nowMs: this.nowMs(),
    });
    if (!updated) {
      return null;
    }

    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: NL_DB_ADMIN_FEATURE_ID,
      operation: "drawer.update",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return toFeatureRecord<AdminDrawerPayload>(updated);
  }

  deleteDrawer(tenantId: string, actorId: string, drawerId: string): boolean {
    const started = performance.now();
    const deleted = this.repo.softDelete({
      tenantId,
      id: drawerId,
      nowMs: this.nowMs(),
    });

    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: NL_DB_ADMIN_FEATURE_ID,
      operation: "drawer.delete",
      units: 1,
      latencyMs,
      statusCode: deleted ? 200 : 404,
      nowMs: this.nowMs(),
    });

    return deleted;
  }

  listQueries(
    tenantId: string,
    drawerId: string,
    limit = 200,
  ): AdminQueryRow[] {
    return this.queryRepo.listByDrawer(tenantId, drawerId, limit);
  }

  executeQuery(
    tenantId: string,
    actorId: string,
    drawerId: string,
    rawInput: ExecuteNlQueryInput,
  ): ExecuteQueryOutcome {
    const started = performance.now();
    if (this.circuitBreaker.isOpen(tenantId)) {
      throw new NlDbCircuitOpenError(tenantId);
    }

    const input = ExecuteNlQuerySchema.parse(rawInput);
    const drawer = this.getDrawer(tenantId, drawerId);
    if (!drawer) {
      throw new NlDbNotFoundError(drawerId);
    }

    try {
      assertSafeIdentifier(input.targetTable, "targetTable");
      if (!drawer.payload.allowedTables.includes(input.targetTable)) {
        throw new NlDbSecurityError(
          `Table "${input.targetTable}" is not in drawer allowlist.`,
        );
      }

      assertSafeNaturalQuery(input.naturalQuery);

      for (const key of Object.keys(input.filters)) {
        assertSafeIdentifier(key, "filters");
      }
      if (input.values) {
        for (const key of Object.keys(input.values)) {
          assertSafeIdentifier(key, "values");
        }
      }

      const isMutating = input.operation !== "select";
      if (
        isMutating &&
        input.environment === "prod" &&
        input.actorRole !== "admin"
      ) {
        throw new NlDbProdLockError(
          `Production ${input.operation.toUpperCase()} requires actorRole="admin" (got "${input.actorRole}").`,
        );
      }

      const effectiveLimit = Math.min(input.limit, drawer.payload.maxLimit);
      const compiled = compileParameterizedSql({
        targetTable: input.targetTable,
        operation: input.operation,
        filters: input.filters,
        values: input.values,
        limit: effectiveLimit,
      });

      const querySha256 = crypto
        .createHash("sha256")
        .update(
          JSON.stringify({
            tenantId,
            drawerId,
            targetTable: input.targetTable,
            operation: input.operation,
            sql: compiled.sql,
            params: compiled.params,
          }),
          "utf8",
        )
        .digest("hex");

      const latencyMs = Math.max(0, Math.round(performance.now() - started));
      const rowsAffected = isMutating ? 1 : 0;

      const queryRecord = this.queryRepo.record({
        tenantId,
        drawerId,
        actorId,
        targetTable: input.targetTable,
        operation: input.operation,
        rowsAffected,
        parameterized: compiled.parameterized,
        latencyMs,
        querySha256,
        nowMs: this.nowMs(),
      });

      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: NL_DB_ADMIN_FEATURE_ID,
        operation: `query.${input.operation}`,
        units: 1,
        latencyMs,
        statusCode: 200,
        nowMs: this.nowMs(),
      });

      this.circuitBreaker.recordSuccess(tenantId);

      return {
        drawerId,
        targetTable: input.targetTable,
        operation: input.operation,
        sql: compiled.sql,
        params: compiled.params,
        parameterized: compiled.parameterized,
        querySha256,
        rowsAffected,
        latencyMs,
        queryRecord,
      };
    } catch (err) {
      if (
        !(err instanceof NlDbSecurityError) &&
        !(err instanceof NlDbProdLockError)
      ) {
        this.circuitBreaker.recordFailure(tenantId);
      }
      throw err;
    }
  }
}
