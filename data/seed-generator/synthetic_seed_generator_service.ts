import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderSeedGeneratorF61 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleSeedRunRepository,
  DrizzleUsageLedgerRepository,
  type FeatureRecord,
  type FeatureStateTable,
  OptimisticLockError,
  type ProdDb,
  type SeedRunRow,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import { TenantCircuitBreaker } from "../../src/server/prod/runtime_primitives";
import {
  type CreateSeedGeneratorInput,
  CreateSeedGeneratorSchema,
  type RunSeedGeneratorInput,
  RunSeedGeneratorSchema,
  type SeedGeneratorPayload,
  type UpdateSeedGeneratorInput,
  UpdateSeedGeneratorSchema,
} from "./synthetic_seed_generator_contracts";

export { OptimisticLockError };

export class SeedGeneratorNotFoundError extends Error {
  readonly code = "SEED_GENERATOR_NOT_FOUND";
  constructor(id: string) {
    super(`Seed generator '${id}' was not found for this tenant.`);
    this.name = "SeedGeneratorNotFoundError";
  }
}

export interface RunSeedResult {
  run: SeedRunRow;
  rows: Array<Record<string, string | number | boolean>>;
  schemaIntrospected: boolean;
  piiDetectedCount: number;
  degradedFallback: boolean;
  latencyMs: number;
}

const SYNTHETIC_PREFIXES = [
  "Atlas",
  "Beacon",
  "Cobalt",
  "Drift",
  "Ember",
  "Fjord",
  "Granite",
  "Harbor",
];

const REAL_PII_PATTERN = /\b\d{3}-\d{2}-\d{4}\b/;

function deterministicInt(seed: string, max: number): number {
  const hash = crypto.createHash("sha256").update(seed).digest();
  return hash.readUInt32BE(0) % Math.max(1, max);
}

function buildSyntheticValue(
  col: { name: string; type: string },
  salt: string,
  index: number,
  domain: string,
): string | number | boolean {
  const key = `${salt}:${domain}:${col.name}:${index}`;
  const n = deterministicInt(key, 10_000);
  if (col.type === "integer") return (n % 500) + 1;
  if (col.type === "real") return Math.round((n / 100) * 100) / 100;
  if (col.type === "boolean") return n % 2 === 0;
  if (col.type === "email") {
    return `synthetic-user-${index}-${n}@example.invalid`;
  }
  if (col.type === "uuid") {
    const h = crypto.createHash("sha256").update(key).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }
  const prefix = SYNTHETIC_PREFIXES[n % SYNTHETIC_PREFIXES.length] ?? "Demo";
  return `${prefix} ${col.name} ${index + 1}`;
}

export class SyntheticSeedGeneratorService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly runs: DrizzleSeedRunRepository;
  private readonly usage: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderSeedGeneratorF61 as unknown as FeatureStateTable,
    );
    this.runs = new DrizzleSeedRunRepository(db);
    this.usage = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(5, 30_000, 30_000, this.nowMs);
  }

  createGenerator(
    tenantId: string,
    actorId: string,
    rawInput: CreateSeedGeneratorInput,
    idempotencyKey?: string,
  ): { record: FeatureRecord<SeedGeneratorPayload>; replayed: boolean } {
    const parsed = CreateSeedGeneratorSchema.parse(rawInput);
    const t0 = performance.now();
    const idemKey = idempotencyKey ?? `f61_${crypto.randomUUID()}`;
    const payload: SeedGeneratorPayload = {
      name: parsed.name,
      domain: parsed.domain,
      targetTable: parsed.targetTable,
      rowCountDefault: parsed.rowCountDefault,
      enforceZeroPii: parsed.enforceZeroPii,
      introspectDrizzleOnMismatch: parsed.introspectDrizzleOnMismatch,
    };
    const { row, deduplicated } = this.repo.create({
      tenantId,
      idempotencyKey: idemKey,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    if (!deduplicated) {
      this.usage.record({
        tenantId,
        actorId,
        featureId: "R36-F61",
        operation: "create_seed_generator",
        units: 1,
        latencyMs,
        statusCode: 201,
        nowMs: this.nowMs(),
      });
    }
    return {
      record: toFeatureRecord<SeedGeneratorPayload>(row),
      replayed: deduplicated,
    };
  }

  getGenerator(
    tenantId: string,
    id: string,
  ): FeatureRecord<SeedGeneratorPayload> | null {
    const row = this.repo.findById(tenantId, id);
    return row ? toFeatureRecord<SeedGeneratorPayload>(row) : null;
  }

  listGenerators(
    tenantId: string,
    limit = 50,
  ): Array<FeatureRecord<SeedGeneratorPayload>> {
    return this.repo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<SeedGeneratorPayload>(row));
  }

  updateGenerator(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: UpdateSeedGeneratorInput,
  ): FeatureRecord<SeedGeneratorPayload> {
    const parsed = UpdateSeedGeneratorSchema.parse(rawInput);
    const existing = this.getGenerator(tenantId, id);
    if (!existing) {
      throw new SeedGeneratorNotFoundError(id);
    }
    const t0 = performance.now();
    const nextPayload: SeedGeneratorPayload = {
      name: parsed.name ?? existing.payload.name,
      domain: parsed.domain ?? existing.payload.domain,
      targetTable: parsed.targetTable ?? existing.payload.targetTable,
      rowCountDefault:
        parsed.rowCountDefault ?? existing.payload.rowCountDefault,
      enforceZeroPii: parsed.enforceZeroPii ?? existing.payload.enforceZeroPii,
      introspectDrizzleOnMismatch:
        parsed.introspectDrizzleOnMismatch ??
        existing.payload.introspectDrizzleOnMismatch,
    };
    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.expectedVersion,
      status: parsed.status ?? existing.status,
      payload: nextPayload,
      nowMs: this.nowMs(),
    });
    if (!updated) {
      throw new SeedGeneratorNotFoundError(id);
    }
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F61",
      operation: "update_seed_generator",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });
    return toFeatureRecord<SeedGeneratorPayload>(updated);
  }

  deleteGenerator(tenantId: string, actorId: string, id: string): boolean {
    const t0 = performance.now();
    const deleted = this.repo.softDelete({ tenantId, id, nowMs: this.nowMs() });
    if (deleted) {
      const latencyMs = Math.max(1, Math.round(performance.now() - t0));
      this.usage.record({
        tenantId,
        actorId,
        featureId: "R36-F61",
        operation: "delete_seed_generator",
        units: 1,
        latencyMs,
        statusCode: 200,
        nowMs: this.nowMs(),
      });
    }
    return deleted;
  }

  listRuns(tenantId: string, generatorId: string): SeedRunRow[] {
    return this.runs.listByGenerator(tenantId, generatorId);
  }

  runSeed(
    tenantId: string,
    actorId: string,
    generatorId: string,
    rawInput: RunSeedGeneratorInput,
  ): RunSeedResult {
    const input = RunSeedGeneratorSchema.parse(rawInput);
    const existing = this.getGenerator(tenantId, generatorId);
    if (!existing) {
      throw new SeedGeneratorNotFoundError(generatorId);
    }
    const started = performance.now();
    const rowCount = input.rowCount ?? existing.payload.rowCountDefault;
    let degradedFallback = false;
    let schemaIntrospected = false;

    if (input.simulateFailure || this.breaker.isOpen(tenantId)) {
      this.breaker.recordFailure(tenantId);
      degradedFallback = true;
      schemaIntrospected = true;
    } else {
      this.breaker.recordSuccess(tenantId);
      schemaIntrospected =
        input.schemaMismatch && existing.payload.introspectDrizzleOnMismatch;
    }

    const columns =
      input.columns.length > 0
        ? input.columns
        : [
            { name: "id", type: "uuid" as const },
            { name: "name", type: "text" as const },
            { name: "email", type: "email" as const },
            { name: "score", type: "integer" as const },
            { name: "active", type: "boolean" as const },
          ];

    const effectiveCount = degradedFallback ? Math.min(rowCount, 10) : rowCount;
    const rows: Array<Record<string, string | number | boolean>> = [];
    let piiDetectedCount = 0;

    for (let i = 0; i < effectiveCount; i++) {
      const record: Record<string, string | number | boolean> = {};
      for (const col of columns) {
        const val = buildSyntheticValue(
          col,
          input.seedSalt,
          i,
          existing.payload.domain,
        );
        if (typeof val === "string" && REAL_PII_PATTERN.test(val)) {
          piiDetectedCount += 1;
        }
        record[col.name] = val;
      }
      rows.push(record);
    }

    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    const seedSha256 = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          tenantId,
          generatorId,
          targetTable: existing.payload.targetTable,
          rows,
        }),
      )
      .digest("hex");

    const run = this.runs.record({
      tenantId,
      generatorId,
      targetTable: existing.payload.targetTable,
      rowsGenerated: rows.length,
      schemaIntrospected,
      piiDetectedCount,
      latencyMs,
      seedSha256,
      nowMs: this.nowMs(),
    });

    this.usage.record({
      tenantId,
      actorId,
      featureId: "R36-F61",
      operation: "run_seed_generator",
      units: rows.length,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return {
      run,
      rows,
      schemaIntrospected,
      piiDetectedCount,
      degradedFallback,
      latencyMs,
    };
  }
}
