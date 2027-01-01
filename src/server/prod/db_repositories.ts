import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { and, asc, desc, eq, isNull, lte, sql } from "drizzle-orm";
import {
  type BetterSQLite3Database,
  drizzle,
} from "drizzle-orm/better-sqlite3";
import * as schema from "../../db/prod_schema";
import type {
  ApiKeyLookupRecord,
  ApiKeyLookupRepository,
  ProdRole,
} from "../auth/prod_auth_guard";
import { sha256Checksum } from "./runtime_primitives";

export type ProdDb = BetterSQLite3Database<typeof schema> & {
  $client: Database.Database;
};

export function createProdSqliteDb(dbPath = ":memory:"): ProdDb {
  const sqlite = new Database(dbPath, { timeout: 10_000 });
  sqlite.pragma("foreign_keys = ON");
  for (const file of [
    "drizzle/0058_prod_batch1_f01_f05.sql",
    "drizzle/0059_prod_batch2_f06_f10.sql",
    "drizzle/0060_prod_batch3_f11_f15.sql",
    "drizzle/0061_prod_batch4_f16_f20.sql",
    "drizzle/0062_prod_batch5_f21_f25.sql",
    "drizzle/0063_prod_batch6_f26_f30.sql",
    "drizzle/0064_prod_batch7_f31_f35.sql",
    "drizzle/0065_prod_batch8_f36_f40.sql",
    "drizzle/0066_prod_batch9_f41_f45.sql",
    "drizzle/0067_prod_batch10_f46_f50.sql",
    "drizzle/0068_prod_batch11_f51_f55.sql",
    "drizzle/0069_prod_batch12_f56_f60.sql",
    "drizzle/0070_prod_batch13_f61_f65.sql",
    "drizzle/0071_prod_batch14_f66_f70.sql",
    "drizzle/0072_prod_batch15_f71_f75.sql",
    "drizzle/0073_prod_batch16_f76_f80.sql",
    "drizzle/0074_stripe_receipts.sql",
  ]) {
    const migrationPath = path.resolve(process.cwd(), file);
    sqlite.exec(fs.readFileSync(migrationPath, "utf8"));
  }
  return drizzle(sqlite, { schema }) as ProdDb;
}

export class DrizzleApiKeyRepository implements ApiKeyLookupRepository {
  private readonly byHash;
  constructor(private readonly db: ProdDb) {
    this.byHash = db
      .select()
      .from(schema.prodApiKeys)
      .where(eq(schema.prodApiKeys.keyHash, sql.placeholder("hash")))
      .limit(1)
      .prepare();
  }

  async createKey(params: {
    keyId: string;
    keyHash: string;
    tenantId: string;
    actorId: string;
    roles: readonly ProdRole[];
    expiresAt?: number | null;
    nowMs?: number;
  }): Promise<void> {
    this.db
      .insert(schema.prodApiKeys)
      .values({
        keyId: params.keyId,
        keyHash: params.keyHash,
        tenantId: params.tenantId,
        actorId: params.actorId,
        rolesJson: JSON.stringify(params.roles),
        revokedAt: null,
        expiresAt: params.expiresAt ?? null,
        createdAt: params.nowMs ?? Date.now(),
      })
      .run();
  }

  async findActiveByKeyHash(
    keyHashHex: string,
  ): Promise<ApiKeyLookupRecord | null> {
    const row = this.byHash.get({ hash: keyHashHex });
    if (!row) return null;
    let roles: ProdRole[] = [];
    try {
      const parsed = JSON.parse(row.rolesJson);
      if (Array.isArray(parsed)) {
        roles = parsed as ProdRole[];
      }
    } catch {
      return null;
    }

    return {
      keyId: row.keyId,
      tenantId: row.tenantId,
      actorId: row.actorId,
      roles,
      revokedAt: row.revokedAt,
      expiresAt: row.expiresAt,
    };
  }
}

export interface UsageLedgerEntry {
  id: string;
  tenantId: string;
  actorId: string;
  featureId: string;
  operation: string;
  units: number;
  latencyMs: number;
  statusCode: number;
  entryHash: string;
  createdAt: number;
}

export class DrizzleUsageLedgerRepository {
  private readonly append;
  constructor(private readonly db: ProdDb) {
    this.append = db
      .insert(schema.prodUsageLedger)
      .values({
        id: sql.placeholder("id"),
        tenantId: sql.placeholder("tenantId"),
        actorId: sql.placeholder("actorId"),
        featureId: sql.placeholder("featureId"),
        operation: sql.placeholder("operation"),
        units: sql.placeholder("units"),
        latencyMs: sql.placeholder("latencyMs"),
        statusCode: sql.placeholder("statusCode"),
        entryHash: sql.placeholder("entryHash"),
        createdAt: sql.placeholder("createdAt"),
      })
      .prepare();
  }

  record(params: {
    tenantId: string;
    actorId: string;
    featureId: string;
    operation: string;
    units: number;
    latencyMs: number;
    statusCode: number;
    nowMs?: number;
  }): UsageLedgerEntry {
    const id = crypto.randomUUID();
    const createdAt = params.nowMs ?? Date.now();
    const entryHash = sha256Checksum({
      id,
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: params.featureId,
      operation: params.operation,
      units: params.units,
      latencyMs: params.latencyMs,
      statusCode: params.statusCode,
      createdAt,
    });
    const entry: UsageLedgerEntry = {
      id,
      tenantId: params.tenantId,
      actorId: params.actorId,
      featureId: params.featureId,
      operation: params.operation,
      units: params.units,
      latencyMs: params.latencyMs,
      statusCode: params.statusCode,
      entryHash,
      createdAt,
    };
    this.append.run({ ...entry });
    return entry;
  }

  listByTenant(tenantId: string, featureId?: string): UsageLedgerEntry[] {
    const whereClause = featureId
      ? and(
          eq(schema.prodUsageLedger.tenantId, tenantId),
          eq(schema.prodUsageLedger.featureId, featureId),
        )
      : eq(schema.prodUsageLedger.tenantId, tenantId);
    return this.db
      .select()
      .from(schema.prodUsageLedger)
      .where(whereClause)
      .orderBy(desc(schema.prodUsageLedger.createdAt))
      .all();
  }
}

export type FeatureStateTable =
  | typeof schema.websiteBuilderCoreF01StateF01
  | typeof schema.websiteBuilderCoreF02StateF02
  | typeof schema.websiteBuilderCoreF03StateF03
  | typeof schema.websiteBuilderCoreF04StateF04
  | typeof schema.websiteBuilderCoreF05StateF05
  | typeof schema.websiteBuilderCoreF06StateF06
  | typeof schema.websiteBuilderCoreF07StateF07
  | typeof schema.websiteBuilderCoreF08StateF08
  | typeof schema.websiteBuilderReliabilityIncidentsF09
  | typeof schema.websiteBuilderAiRoutingTracesF10
  | typeof schema.websiteBuilderTelemetrySloWindowsF11
  | typeof schema.websiteBuilderMcpToolInvocationsF12
  | typeof schema.websiteBuilderCloudeventsOutboxF13
  | typeof schema.websiteBuilderSearchSyncCheckpointsF14
  | typeof schema.websiteBuilderCiQualitySnapshotsF15
  | typeof schema.websiteBuilderApiKeyGrantsF16
  | typeof schema.websiteBuilderStoragePartitionCatalogF17
  | typeof schema.websiteBuilderSecurityAuditLedgerF18
  | typeof schema.websiteBuilderOnboardingProgressF19
  | typeof schema.websiteBuilderBillingEntitlementsF20;

export interface FeatureRecord<TPayload = Record<string, unknown>> {
  id: string;
  tenantId: string;
  name: string;
  status: string;
  version: number;
  payload: TPayload;
  auditChecksum: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export function toFeatureRecord<TPayload>(
  row: FeatureStateRow,
): FeatureRecord<TPayload> {
  const payload = JSON.parse(row.payloadJson) as TPayload & { name?: string };
  return {
    id: row.id,
    tenantId: row.tenantId,
    name: typeof payload.name === "string" ? payload.name : row.id,
    status: row.status,
    version: row.version,
    payload,
    auditChecksum: row.auditChecksum,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  };
}

export interface FeatureStateRow {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  status: string;
  payloadJson: string;
  auditChecksum: string;
  version: number;
  deletedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export class OptimisticLockError extends Error {
  readonly code = "VERSION_CONFLICT";
  constructor(
    public readonly expectedVersion: number,
    public readonly actualVersion: number,
  ) {
    super(
      `Optimistic lock conflict: expected version ${expectedVersion}, actual ${actualVersion}.`,
    );
  }
}

export class DrizzleFeatureStateRepository {
  private readonly receipt;
  private readonly insertState;
  constructor(
    private readonly db: ProdDb,
    private readonly table: FeatureStateTable,
  ) {
    this.insertState = db
      .insert(table)
      .values({
        id: sql.placeholder("id"),
        tenantId: sql.placeholder("tenantId"),
        idempotencyKey: sql.placeholder("idempotencyKey"),
        status: sql.placeholder("status"),
        payloadJson: sql.placeholder("payloadJson"),
        auditChecksum: sql.placeholder("auditChecksum"),
        version: sql.placeholder("version"),
        deletedAt: sql.placeholder("deletedAt"),
        createdAt: sql.placeholder("createdAt"),
        updatedAt: sql.placeholder("updatedAt"),
      })
      .prepare();
    // Reuse one statement per connection and table on the router's hot path.
    // Bind both values on every lookup. No row crosses transaction boundaries.
    this.receipt = db
      .select()
      .from(table)
      .where(
        and(
          eq(table.tenantId, sql.placeholder("tenantId")),
          eq(table.idempotencyKey, sql.placeholder("idempotencyKey")),
        ),
      )
      .limit(1)
      .prepare();
  }

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): FeatureStateRow | null {
    return (
      (this.receipt.get({ tenantId, idempotencyKey }) as
        | FeatureStateRow
        | undefined) ?? null
    );
  }

  findById(tenantId: string, id: string): FeatureStateRow | null {
    const rows = this.db
      .select()
      .from(this.table)
      .where(
        and(
          eq(this.table.tenantId, tenantId),
          eq(this.table.id, id),
          isNull(this.table.deletedAt),
        ),
      )
      .limit(1)
      .all();
    return (rows[0] as FeatureStateRow | undefined) ?? null;
  }

  /**
   * Used exclusively to detect cross-tenant IDOR (returns owner tenantId if row exists).
   */
  findOwnerTenantById(id: string): string | null {
    const rows = this.db
      .select({ tenantId: this.table.tenantId })
      .from(this.table)
      .where(and(eq(this.table.id, id), isNull(this.table.deletedAt)))
      .limit(1)
      .all();
    return rows[0]?.tenantId ?? null;
  }

  listByTenant(tenantId: string, limit = 50): FeatureStateRow[] {
    return this.db
      .select()
      .from(this.table)
      .where(
        and(eq(this.table.tenantId, tenantId), isNull(this.table.deletedAt)),
      )
      .orderBy(desc(this.table.updatedAt))
      .limit(limit)
      .all() as FeatureStateRow[];
  }

  create(params: {
    id?: string;
    tenantId: string;
    idempotencyKey: string;
    status: string;
    payload: unknown;
    nowMs?: number;
  }): { row: FeatureStateRow; deduplicated: boolean } {
    const existing = this.findByIdempotencyKey(
      params.tenantId,
      params.idempotencyKey,
    );
    if (existing) {
      return { row: existing, deduplicated: true };
    }

    const now = params.nowMs ?? Date.now();
    const id = params.id ?? crypto.randomUUID();
    const payloadJson = JSON.stringify(params.payload);
    const auditChecksum = sha256Checksum({
      id,
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status: params.status,
      payload: params.payload,
      version: 1,
    });

    const row: FeatureStateRow = {
      id,
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      status: params.status,
      payloadJson,
      auditChecksum,
      version: 1,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    this.insertState.run({ ...row });
    return { row, deduplicated: false };
  }

  updateWithOptimisticLock(params: {
    tenantId: string;
    id: string;
    expectedVersion: number;
    status?: string;
    payload?: unknown;
    nowMs?: number;
  }): FeatureStateRow | null {
    const current = this.findById(params.tenantId, params.id);
    if (!current) return null;
    if (current.version !== params.expectedVersion) {
      throw new OptimisticLockError(params.expectedVersion, current.version);
    }

    const nextVersion = current.version + 1;
    const nextStatus = params.status ?? current.status;
    const nextPayload =
      params.payload !== undefined
        ? params.payload
        : JSON.parse(current.payloadJson);
    const nextPayloadJson = JSON.stringify(nextPayload);
    const now = params.nowMs ?? Date.now();
    const nextChecksum = sha256Checksum({
      id: current.id,
      tenantId: current.tenantId,
      idempotencyKey: current.idempotencyKey,
      status: nextStatus,
      payload: nextPayload,
      version: nextVersion,
      previousChecksum: current.auditChecksum,
    });

    const result = this.db
      .update(this.table)
      .set({
        status: nextStatus,
        payloadJson: nextPayloadJson,
        auditChecksum: nextChecksum,
        version: sql`${this.table.version} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(this.table.id, params.id),
          eq(this.table.tenantId, params.tenantId),
          eq(this.table.version, params.expectedVersion),
          isNull(this.table.deletedAt),
        ),
      )
      .run();

    if (result.changes === 0) {
      const latest = this.findById(params.tenantId, params.id);
      throw new OptimisticLockError(
        params.expectedVersion,
        latest?.version ?? -1,
      );
    }

    return this.findById(params.tenantId, params.id);
  }

  softDelete(params: {
    tenantId: string;
    id: string;
    nowMs?: number;
  }): boolean {
    const now = params.nowMs ?? Date.now();
    const result = this.db
      .update(this.table)
      .set({
        status: "deleted",
        deletedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(this.table.id, params.id),
          eq(this.table.tenantId, params.tenantId),
          isNull(this.table.deletedAt),
        ),
      )
      .run();
    return result.changes > 0;
  }
}

export type DurableQueueStatus =
  | "pending"
  | "processing"
  | "acked"
  | "dead_letter";

export interface DurableQueueRow {
  id: string;
  tenantId: string;
  deploymentId: string;
  targetKey: string;
  payloadJson: string;
  status: string;
  attempts: number;
  maxRetries: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export class DrizzleDurableQueueRepository {
  constructor(private readonly db: ProdDb) {}

  enqueue(params: {
    tenantId: string;
    deploymentId: string;
    targetKey: string;
    payload: unknown;
    maxRetries: number;
    nowMs?: number;
  }): DurableQueueRow {
    const now = params.nowMs ?? Date.now();
    const id = `dq_${crypto.randomUUID()}`;
    const row: DurableQueueRow = {
      id,
      tenantId: params.tenantId,
      deploymentId: params.deploymentId,
      targetKey: params.targetKey,
      payloadJson: JSON.stringify(params.payload),
      status: "pending",
      attempts: 0,
      maxRetries: params.maxRetries,
      nextAttemptAt: now,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.db.insert(schema.websiteBuilderF07DurableQueue).values(row).run();
    return row;
  }

  claimReady(
    tenantId: string,
    limit = 25,
    nowMs = Date.now(),
  ): DurableQueueRow[] {
    const rows = this.db
      .select()
      .from(schema.websiteBuilderF07DurableQueue)
      .where(
        and(
          eq(schema.websiteBuilderF07DurableQueue.tenantId, tenantId),
          eq(schema.websiteBuilderF07DurableQueue.status, "pending"),
          lte(schema.websiteBuilderF07DurableQueue.nextAttemptAt, nowMs),
        ),
      )
      .orderBy(asc(schema.websiteBuilderF07DurableQueue.nextAttemptAt))
      .limit(limit)
      .all();

    const claimed: DurableQueueRow[] = [];
    for (const r of rows) {
      const nextAttempts = r.attempts + 1;
      this.db
        .update(schema.websiteBuilderF07DurableQueue)
        .set({
          status: "processing",
          attempts: nextAttempts,
          updatedAt: nowMs,
        })
        .where(
          and(
            eq(schema.websiteBuilderF07DurableQueue.id, r.id),
            eq(schema.websiteBuilderF07DurableQueue.tenantId, tenantId),
          ),
        )
        .run();
      claimed.push({
        ...r,
        status: "processing",
        attempts: nextAttempts,
        updatedAt: nowMs,
      });
    }
    return claimed;
  }

  ack(
    tenantId: string,
    id: string,
    nowMs = Date.now(),
  ): DurableQueueRow | null {
    const existing = this.findById(tenantId, id);
    if (!existing) return null;
    this.db
      .update(schema.websiteBuilderF07DurableQueue)
      .set({ status: "acked", updatedAt: nowMs })
      .where(
        and(
          eq(schema.websiteBuilderF07DurableQueue.id, id),
          eq(schema.websiteBuilderF07DurableQueue.tenantId, tenantId),
        ),
      )
      .run();
    return { ...existing, status: "acked", updatedAt: nowMs };
  }

  nackWithBackoff(params: {
    tenantId: string;
    id: string;
    errorMessage: string;
    backoffMs: number;
    nowMs?: number;
  }): DurableQueueRow | null {
    const now = params.nowMs ?? Date.now();
    const existing = this.findById(params.tenantId, params.id);
    if (!existing) return null;
    const isDlq = existing.attempts >= existing.maxRetries;
    const nextStatus: DurableQueueStatus = isDlq ? "dead_letter" : "pending";
    const nextAttemptAt = isDlq ? now : now + Math.max(10, params.backoffMs);
    this.db
      .update(schema.websiteBuilderF07DurableQueue)
      .set({
        status: nextStatus,
        nextAttemptAt,
        lastError: params.errorMessage,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.websiteBuilderF07DurableQueue.id, params.id),
          eq(schema.websiteBuilderF07DurableQueue.tenantId, params.tenantId),
        ),
      )
      .run();
    return {
      ...existing,
      status: nextStatus,
      nextAttemptAt,
      lastError: params.errorMessage,
      updatedAt: now,
    };
  }

  findById(tenantId: string, id: string): DurableQueueRow | null {
    const rows = this.db
      .select()
      .from(schema.websiteBuilderF07DurableQueue)
      .where(
        and(
          eq(schema.websiteBuilderF07DurableQueue.tenantId, tenantId),
          eq(schema.websiteBuilderF07DurableQueue.id, id),
        ),
      )
      .limit(1)
      .all();
    return rows[0] ?? null;
  }

  listByTenant(tenantId: string, limit = 100): DurableQueueRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF07DurableQueue)
      .where(eq(schema.websiteBuilderF07DurableQueue.tenantId, tenantId))
      .orderBy(desc(schema.websiteBuilderF07DurableQueue.createdAt))
      .limit(limit)
      .all();
  }
}

export interface PersistedRebacTupleRow {
  id: string;
  tenantId: string;
  subject: string;
  relation: string;
  objectType: string;
  objectId: string;
  createdAt: number;
}

export interface PersistedOutboxRow {
  id: string;
  tenantId: string;
  eventType: string;
  payloadJson: string;
  status: string;
  attempts: number;
  receiptHash: string | null;
  dispatchedAt: number | null;
  createdAt: number;
}

export class DrizzleRebacStoreRepository {
  constructor(private readonly db: ProdDb) {}

  upsertTuple(params: {
    tenantId: string;
    subject: string;
    relation: string;
    objectType: string;
    objectId: string;
    nowMs?: number;
  }): PersistedRebacTupleRow {
    const now = params.nowMs ?? Date.now();
    const existing = this.db
      .select()
      .from(schema.websiteBuilderF09RebacTuples)
      .where(
        and(
          eq(schema.websiteBuilderF09RebacTuples.tenantId, params.tenantId),
          eq(schema.websiteBuilderF09RebacTuples.subject, params.subject),
          eq(schema.websiteBuilderF09RebacTuples.relation, params.relation),
          eq(schema.websiteBuilderF09RebacTuples.objectType, params.objectType),
          eq(schema.websiteBuilderF09RebacTuples.objectId, params.objectId),
        ),
      )
      .limit(1)
      .all();
    if (existing[0]) return existing[0];

    const row: PersistedRebacTupleRow = {
      id: `rt_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      subject: params.subject,
      relation: params.relation,
      objectType: params.objectType,
      objectId: params.objectId,
      createdAt: now,
    };
    this.db.insert(schema.websiteBuilderF09RebacTuples).values(row).run();
    return row;
  }

  deleteTuple(params: {
    tenantId: string;
    subject: string;
    relation: string;
    objectType: string;
    objectId: string;
  }): boolean {
    const res = this.db
      .delete(schema.websiteBuilderF09RebacTuples)
      .where(
        and(
          eq(schema.websiteBuilderF09RebacTuples.tenantId, params.tenantId),
          eq(schema.websiteBuilderF09RebacTuples.subject, params.subject),
          eq(schema.websiteBuilderF09RebacTuples.relation, params.relation),
          eq(schema.websiteBuilderF09RebacTuples.objectType, params.objectType),
          eq(schema.websiteBuilderF09RebacTuples.objectId, params.objectId),
        ),
      )
      .run();
    return res.changes > 0;
  }

  listTuplesByTenant(tenantId: string): PersistedRebacTupleRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF09RebacTuples)
      .where(eq(schema.websiteBuilderF09RebacTuples.tenantId, tenantId))
      .all();
  }

  enqueueOutbox(params: {
    tenantId: string;
    eventType: string;
    payload: unknown;
    nowMs?: number;
  }): PersistedOutboxRow {
    const now = params.nowMs ?? Date.now();
    const row: PersistedOutboxRow = {
      id: `obx_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      eventType: params.eventType,
      payloadJson: JSON.stringify(params.payload),
      status: "pending",
      attempts: 0,
      receiptHash: null,
      dispatchedAt: null,
      createdAt: now,
    };
    this.db.insert(schema.websiteBuilderF09Outbox).values(row).run();
    return row;
  }

  replayPendingOutbox(
    tenantId: string,
    limit = 50,
    nowMs = Date.now(),
  ): PersistedOutboxRow[] {
    const pending = this.db
      .select()
      .from(schema.websiteBuilderF09Outbox)
      .where(
        and(
          eq(schema.websiteBuilderF09Outbox.tenantId, tenantId),
          eq(schema.websiteBuilderF09Outbox.status, "pending"),
        ),
      )
      .orderBy(asc(schema.websiteBuilderF09Outbox.createdAt))
      .limit(limit)
      .all();

    const dispatched: PersistedOutboxRow[] = [];
    for (const item of pending) {
      const receiptHash = sha256Checksum({
        outboxId: item.id,
        tenantId,
        eventType: item.eventType,
        payloadJson: item.payloadJson,
        dispatchedAt: nowMs,
      });
      this.db
        .update(schema.websiteBuilderF09Outbox)
        .set({
          status: "dispatched",
          attempts: item.attempts + 1,
          receiptHash,
          dispatchedAt: nowMs,
        })
        .where(
          and(
            eq(schema.websiteBuilderF09Outbox.id, item.id),
            eq(schema.websiteBuilderF09Outbox.tenantId, tenantId),
          ),
        )
        .run();
      dispatched.push({
        ...item,
        status: "dispatched",
        attempts: item.attempts + 1,
        receiptHash,
        dispatchedAt: nowMs,
      });
    }
    return dispatched;
  }

  listOutboxByTenant(tenantId: string): PersistedOutboxRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF09Outbox)
      .where(eq(schema.websiteBuilderF09Outbox.tenantId, tenantId))
      .orderBy(desc(schema.websiteBuilderF09Outbox.createdAt))
      .all();
  }
}

export interface WorkflowOutboxRow {
  id: string;
  tenantId: string;
  workflowId: string;
  targetUrl: string;
  eventId: string;
  eventType: string;
  envelopeJson: string;
  signatureHex: string;
  status: string;
  attempts: number;
  maxRetries: number;
  nextAttemptAt: number;
  receiptHash: string | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export class DrizzleWorkflowOutboxRepository {
  constructor(private readonly db: ProdDb) {}

  enqueue(params: {
    tenantId: string;
    workflowId: string;
    targetUrl: string;
    eventId: string;
    eventType: string;
    envelopeJson: string;
    signatureHex: string;
    maxRetries?: number;
    nowMs?: number;
  }): WorkflowOutboxRow {
    const now = params.nowMs ?? Date.now();
    const row: WorkflowOutboxRow = {
      id: crypto.randomUUID(),
      tenantId: params.tenantId,
      workflowId: params.workflowId,
      targetUrl: params.targetUrl,
      eventId: params.eventId,
      eventType: params.eventType,
      envelopeJson: params.envelopeJson,
      signatureHex: params.signatureHex,
      status: "pending",
      attempts: 0,
      maxRetries: params.maxRetries ?? 3,
      nextAttemptAt: now,
      receiptHash: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.db.insert(schema.websiteBuilderF13WorkflowOutbox).values(row).run();
    return row;
  }

  claimPending(
    tenantId: string,
    limit = 25,
    nowMs = Date.now(),
  ): WorkflowOutboxRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF13WorkflowOutbox)
      .where(
        and(
          eq(schema.websiteBuilderF13WorkflowOutbox.tenantId, tenantId),
          eq(schema.websiteBuilderF13WorkflowOutbox.status, "pending"),
          lte(schema.websiteBuilderF13WorkflowOutbox.nextAttemptAt, nowMs),
        ),
      )
      .orderBy(asc(schema.websiteBuilderF13WorkflowOutbox.nextAttemptAt))
      .limit(limit)
      .all();
  }

  markDelivered(
    tenantId: string,
    id: string,
    nowMs = Date.now(),
  ): WorkflowOutboxRow | null {
    const rows = this.db
      .select()
      .from(schema.websiteBuilderF13WorkflowOutbox)
      .where(
        and(
          eq(schema.websiteBuilderF13WorkflowOutbox.tenantId, tenantId),
          eq(schema.websiteBuilderF13WorkflowOutbox.id, id),
        ),
      )
      .limit(1)
      .all();
    const existing = rows[0];
    if (!existing) return null;
    const receiptHash = sha256Checksum({
      id: existing.id,
      tenantId,
      eventId: existing.eventId,
      deliveredAt: nowMs,
    });
    const nextAttempts = existing.attempts + 1;
    this.db
      .update(schema.websiteBuilderF13WorkflowOutbox)
      .set({
        status: "delivered",
        attempts: nextAttempts,
        receiptHash,
        lastError: null,
        updatedAt: nowMs,
      })
      .where(
        and(
          eq(schema.websiteBuilderF13WorkflowOutbox.tenantId, tenantId),
          eq(schema.websiteBuilderF13WorkflowOutbox.id, id),
        ),
      )
      .run();
    return {
      ...existing,
      status: "delivered",
      attempts: nextAttempts,
      receiptHash,
      lastError: null,
      updatedAt: nowMs,
    };
  }

  nackOrDeadLetter(params: {
    tenantId: string;
    id: string;
    errorMessage: string;
    backoffMs: number;
    nowMs?: number;
  }): WorkflowOutboxRow | null {
    const now = params.nowMs ?? Date.now();
    const rows = this.db
      .select()
      .from(schema.websiteBuilderF13WorkflowOutbox)
      .where(
        and(
          eq(schema.websiteBuilderF13WorkflowOutbox.tenantId, params.tenantId),
          eq(schema.websiteBuilderF13WorkflowOutbox.id, params.id),
        ),
      )
      .limit(1)
      .all();
    const existing = rows[0];
    if (!existing) return null;
    const nextAttempts = existing.attempts + 1;
    const nextStatus =
      nextAttempts >= existing.maxRetries ? "dead_letter" : "pending";
    const nextAttemptAt = now + Math.max(10, params.backoffMs);
    this.db
      .update(schema.websiteBuilderF13WorkflowOutbox)
      .set({
        status: nextStatus,
        attempts: nextAttempts,
        nextAttemptAt,
        lastError: params.errorMessage,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.websiteBuilderF13WorkflowOutbox.tenantId, params.tenantId),
          eq(schema.websiteBuilderF13WorkflowOutbox.id, params.id),
        ),
      )
      .run();
    return {
      ...existing,
      status: nextStatus,
      attempts: nextAttempts,
      nextAttemptAt,
      lastError: params.errorMessage,
      updatedAt: now,
    };
  }

  listByTenant(tenantId: string, limit = 100): WorkflowOutboxRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF13WorkflowOutbox)
      .where(eq(schema.websiteBuilderF13WorkflowOutbox.tenantId, tenantId))
      .orderBy(desc(schema.websiteBuilderF13WorkflowOutbox.createdAt))
      .limit(limit)
      .all();
  }
}

export interface SearchDocumentRow {
  id: string;
  tenantId: string;
  docId: string;
  title: string;
  content: string;
  tokensJson: string;
  embeddingJson: string;
  metadataJson: string;
  updatedAt: number;
}

export class SearchOwnershipError extends Error {}
export class DrizzleSearchDocumentRepository {
  constructor(private readonly db: ProdDb) {}

  upsertDocument(params: {
    tenantId: string;
    docId: string;
    title: string;
    content: string;
    tokens: string[];
    access?: { owner: string; readers: string[]; batch: string };
    embedding: number[];
    metadata?: Record<string, unknown>;
    nowMs?: number;
  }): SearchDocumentRow {
    const now = params.nowMs ?? Date.now();
    const existing = this.db
      .select()
      .from(schema.websiteBuilderF14SearchDocuments)
      .where(
        and(
          eq(schema.websiteBuilderF14SearchDocuments.tenantId, params.tenantId),
          eq(schema.websiteBuilderF14SearchDocuments.docId, params.docId),
        ),
      )
      .limit(1)
      .all()[0];

    const tokensJson = JSON.stringify(params.tokens);
    const embeddingJson = JSON.stringify(params.embedding);
    // Existing client metadata was always a JSON object. The tuple below is
    // server-authored, so legacy metadata cannot impersonate a grant.
    const metadataJson = JSON.stringify(
      params.access
        ? [
            "acl1",
            params.access.owner,
            params.access.readers,
            params.access.batch,
            params.metadata ?? {},
          ]
        : (params.metadata ?? {}),
    );
    if (existing && params.access) {
      const acl: unknown = JSON.parse(existing.metadataJson);
      if (
        !Array.isArray(acl) ||
        acl[0] !== "acl1" ||
        acl[1] !== params.access.owner
      )
        throw new SearchOwnershipError();
    }

    if (existing) {
      this.db
        .update(schema.websiteBuilderF14SearchDocuments)
        .set({
          title: params.title,
          content: params.content,
          tokensJson,
          embeddingJson,
          metadataJson,
          updatedAt: now,
        })
        .where(
          and(
            eq(
              schema.websiteBuilderF14SearchDocuments.tenantId,
              params.tenantId,
            ),
            eq(schema.websiteBuilderF14SearchDocuments.docId, params.docId),
          ),
        )
        .run();
      return {
        ...existing,
        title: params.title,
        content: params.content,
        tokensJson,
        embeddingJson,
        metadataJson,
        updatedAt: now,
      };
    }

    const row: SearchDocumentRow = {
      id: crypto.randomUUID(),
      tenantId: params.tenantId,
      docId: params.docId,
      title: params.title,
      content: params.content,
      tokensJson,
      embeddingJson,
      metadataJson,
      updatedAt: now,
    };
    this.db.insert(schema.websiteBuilderF14SearchDocuments).values(row).run();
    return row;
  }

  listVisible(tenantId: string, actorId: string): SearchDocumentRow[] {
    const d = schema.websiteBuilderF14SearchDocuments;
    // Apply grants before pagination, BM25 document frequencies and ANN ranking.
    return this.db
      .select()
      .from(d)
      .where(
        and(
          eq(d.tenantId, tenantId),
          sql`json_extract(${d.metadataJson}, '$[0]') = 'acl1'
         AND (json_extract(${d.metadataJson}, '$[1]') = ${actorId}
         OR EXISTS (SELECT 1 FROM json_each(${d.metadataJson}, '$[2]') WHERE value = ${actorId}))`,
        ),
      )
      .orderBy(desc(d.updatedAt), asc(d.docId))
      .limit(2000)
      .all()
      .map((row) => ({
        ...row,
        metadataJson: JSON.stringify(JSON.parse(row.metadataJson)[4]),
      }));
  }
  retireBatch(tenantId: string, actorId: string, batch: string) {
    const d = schema.websiteBuilderF14SearchDocuments;
    return this.db
      .delete(d)
      .where(
        and(
          eq(d.tenantId, tenantId),
          sql`json_extract(${d.metadataJson}, '$[0]') = 'acl1' AND json_extract(${d.metadataJson}, '$[1]') = ${actorId} AND json_extract(${d.metadataJson}, '$[3]') = ${batch}`,
        ),
      )
      .run();
  }
  listByTenant(tenantId: string, limit = 500): SearchDocumentRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF14SearchDocuments)
      .where(eq(schema.websiteBuilderF14SearchDocuments.tenantId, tenantId))
      .orderBy(desc(schema.websiteBuilderF14SearchDocuments.updatedAt))
      .limit(limit)
      .all();
  }

  deleteDocument(tenantId: string, docId: string): boolean {
    const res = this.db
      .delete(schema.websiteBuilderF14SearchDocuments)
      .where(
        and(
          eq(schema.websiteBuilderF14SearchDocuments.tenantId, tenantId),
          eq(schema.websiteBuilderF14SearchDocuments.docId, docId),
        ),
      )
      .run();
    return res.changes > 0;
  }
}

export interface BackupSnapshotRow {
  id: string;
  tenantId: string;
  partitionName: string;
  shardIndex: number;
  bucketRange: string;
  storageUri: string;
  manifestSha256: string;
  rowCount: number;
  sizeBytes: number;
  status: string;
  createdAt: number;
}

export class DrizzleBackupSnapshotRepository {
  constructor(private readonly db: ProdDb) {}

  createSnapshot(params: {
    tenantId: string;
    partitionName: string;
    shardIndex: number;
    bucketRange: string;
    storageUri: string;
    manifestSha256: string;
    rowCount: number;
    sizeBytes: number;
    status?: string;
    nowMs?: number;
  }): BackupSnapshotRow {
    const row: BackupSnapshotRow = {
      id: `snap_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      partitionName: params.partitionName,
      shardIndex: params.shardIndex,
      bucketRange: params.bucketRange,
      storageUri: params.storageUri,
      manifestSha256: params.manifestSha256,
      rowCount: params.rowCount,
      sizeBytes: params.sizeBytes,
      status: params.status ?? "verified",
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF17BackupSnapshots).values(row).run();
    return row;
  }

  listByTenant(tenantId: string, limit = 100): BackupSnapshotRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF17BackupSnapshots)
      .where(eq(schema.websiteBuilderF17BackupSnapshots.tenantId, tenantId))
      .orderBy(desc(schema.websiteBuilderF17BackupSnapshots.createdAt))
      .limit(limit)
      .all();
  }
}

export interface VaultEnvelopeRow {
  id: string;
  tenantId: string;
  vaultKeyId: string;
  algorithm: string;
  ivBase64: string;
  authTagBase64: string;
  ciphertextBase64: string;
  aadSha256: string;
  keyVersion: number;
  createdAt: number;
  revokedAt: number | null;
}

export class DrizzleVaultEnvelopeRepository {
  constructor(private readonly db: ProdDb) {}

  storeEnvelope(params: {
    tenantId: string;
    vaultKeyId: string;
    algorithm: string;
    ivBase64: string;
    authTagBase64: string;
    ciphertextBase64: string;
    aadSha256: string;
    keyVersion?: number;
    nowMs?: number;
  }): VaultEnvelopeRow {
    const row: VaultEnvelopeRow = {
      id: `env_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      vaultKeyId: params.vaultKeyId,
      algorithm: params.algorithm,
      ivBase64: params.ivBase64,
      authTagBase64: params.authTagBase64,
      ciphertextBase64: params.ciphertextBase64,
      aadSha256: params.aadSha256,
      keyVersion: params.keyVersion ?? 1,
      createdAt: params.nowMs ?? Date.now(),
      revokedAt: null,
    };
    this.db.insert(schema.websiteBuilderF18VaultEnvelopes).values(row).run();
    return row;
  }

  findById(tenantId: string, id: string): VaultEnvelopeRow | null {
    const rows = this.db
      .select()
      .from(schema.websiteBuilderF18VaultEnvelopes)
      .where(
        and(
          eq(schema.websiteBuilderF18VaultEnvelopes.tenantId, tenantId),
          eq(schema.websiteBuilderF18VaultEnvelopes.id, id),
          isNull(schema.websiteBuilderF18VaultEnvelopes.revokedAt),
        ),
      )
      .limit(1)
      .all();
    return rows[0] ?? null;
  }

  listByTenant(tenantId: string, limit = 100): VaultEnvelopeRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF18VaultEnvelopes)
      .where(
        and(
          eq(schema.websiteBuilderF18VaultEnvelopes.tenantId, tenantId),
          isNull(schema.websiteBuilderF18VaultEnvelopes.revokedAt),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF18VaultEnvelopes.createdAt))
      .limit(limit)
      .all();
  }

  revokeEnvelope(tenantId: string, id: string, nowMs = Date.now()): boolean {
    const res = this.db
      .update(schema.websiteBuilderF18VaultEnvelopes)
      .set({ revokedAt: nowMs })
      .where(
        and(
          eq(schema.websiteBuilderF18VaultEnvelopes.tenantId, tenantId),
          eq(schema.websiteBuilderF18VaultEnvelopes.id, id),
          isNull(schema.websiteBuilderF18VaultEnvelopes.revokedAt),
        ),
      )
      .run();
    return res.changes > 0;
  }
}

export interface BillingUsageMeterRow {
  id: string;
  tenantId: string;
  metricName: string;
  windowKey: string;
  quantity: number;
  unitPriceMicros: number;
  idempotencyKey: string;
  recordedAt: number;
}

export class DrizzleBillingUsageMeterRepository {
  constructor(private readonly db: ProdDb) {}

  sumUsage(tenantId: string, windowKey: string, metricName: string) {
    const table = schema.websiteBuilderF20UsageMeters;
    return this.db
      .select({ units: sql<number>`coalesce(sum(${table.quantity}), 0)` })
      .from(table)
      .where(
        and(
          eq(table.tenantId, tenantId),
          eq(table.windowKey, windowKey),
          eq(table.metricName, metricName),
        ),
      )
      .get()!.units;
  }
  recordUsage(params: {
    tenantId: string;
    metricName: string;
    windowKey: string;
    quantity: number;
    unitPriceMicros: number;
    idempotencyKey: string;
    nowMs?: number;
  }): { row: BillingUsageMeterRow; deduplicated: boolean } {
    const existing = this.db
      .select()
      .from(schema.websiteBuilderF20UsageMeters)
      .where(
        and(
          eq(schema.websiteBuilderF20UsageMeters.tenantId, params.tenantId),
          eq(
            schema.websiteBuilderF20UsageMeters.idempotencyKey,
            params.idempotencyKey,
          ),
        ),
      )
      .limit(1)
      .all()[0];
    if (existing) {
      return { row: existing, deduplicated: true };
    }
    const row: BillingUsageMeterRow = {
      id: `mtr_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      metricName: params.metricName,
      windowKey: params.windowKey,
      quantity: params.quantity,
      unitPriceMicros: params.unitPriceMicros,
      idempotencyKey: params.idempotencyKey,
      recordedAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF20UsageMeters).values(row).run();
    return { row, deduplicated: false };
  }

  listByTenantWindow(
    tenantId: string,
    windowKey?: string,
    limit = 500,
  ): BillingUsageMeterRow[] {
    if (windowKey) {
      return this.db
        .select()
        .from(schema.websiteBuilderF20UsageMeters)
        .where(
          and(
            eq(schema.websiteBuilderF20UsageMeters.tenantId, tenantId),
            eq(schema.websiteBuilderF20UsageMeters.windowKey, windowKey),
          ),
        )
        .orderBy(desc(schema.websiteBuilderF20UsageMeters.recordedAt))
        .limit(limit)
        .all();
    }
    return this.db
      .select()
      .from(schema.websiteBuilderF20UsageMeters)
      .where(eq(schema.websiteBuilderF20UsageMeters.tenantId, tenantId))
      .orderBy(desc(schema.websiteBuilderF20UsageMeters.recordedAt))
      .limit(limit)
      .all();
  }
}

export interface CrdtDeltaRow {
  id: string;
  tenantId: string;
  docId: string;
  clientId: string;
  lamportClock: number;
  vectorClockJson: string;
  deltaJson: string;
  deltaSha256: string;
  createdAt: number;
}

export class DrizzleCrdtDeltaRepository {
  constructor(private readonly db: ProdDb) {}

  appendDelta(params: {
    tenantId: string;
    docId: string;
    clientId: string;
    lamportClock: number;
    vectorClock: Record<string, number>;
    delta: Record<string, unknown>;
    nowMs?: number;
  }): CrdtDeltaRow {
    const vectorClockJson = JSON.stringify(params.vectorClock);
    const deltaJson = JSON.stringify(params.delta);
    const row: CrdtDeltaRow = {
      id: `crdt_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      docId: params.docId,
      clientId: params.clientId,
      lamportClock: params.lamportClock,
      vectorClockJson,
      deltaJson,
      deltaSha256: sha256Checksum({
        tenantId: params.tenantId,
        docId: params.docId,
        clientId: params.clientId,
        lamportClock: params.lamportClock,
        delta: params.delta,
      }),
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF22CrdtDeltas).values(row).run();
    return row;
  }

  listByDoc(tenantId: string, docId: string, limit = 500): CrdtDeltaRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF22CrdtDeltas)
      .where(
        and(
          eq(schema.websiteBuilderF22CrdtDeltas.tenantId, tenantId),
          eq(schema.websiteBuilderF22CrdtDeltas.docId, docId),
        ),
      )
      .orderBy(asc(schema.websiteBuilderF22CrdtDeltas.lamportClock))
      .limit(limit)
      .all();
  }
}

export interface EmbedTokenRow {
  id: string;
  tenantId: string;
  dashboardId: string;
  jti: string;
  subject: string;
  rlsFilterJson: string;
  tokenSha256: string;
  expiresAt: number;
  revokedAt: number | null;
  createdAt: number;
}

export class DrizzleEmbedTokenRepository {
  constructor(private readonly db: ProdDb) {}

  recordMinted(params: {
    tenantId: string;
    dashboardId: string;
    jti: string;
    subject: string;
    rlsFilter: Record<string, unknown>;
    tokenSha256: string;
    expiresAt: number;
    nowMs?: number;
  }): EmbedTokenRow {
    const row: EmbedTokenRow = {
      id: `emb_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      dashboardId: params.dashboardId,
      jti: params.jti,
      subject: params.subject,
      rlsFilterJson: JSON.stringify(params.rlsFilter),
      tokenSha256: params.tokenSha256,
      expiresAt: params.expiresAt,
      revokedAt: null,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF23EmbedTokens).values(row).run();
    return row;
  }

  findByJti(tenantId: string, jti: string): EmbedTokenRow | null {
    return (
      this.db
        .select()
        .from(schema.websiteBuilderF23EmbedTokens)
        .where(
          and(
            eq(schema.websiteBuilderF23EmbedTokens.tenantId, tenantId),
            eq(schema.websiteBuilderF23EmbedTokens.jti, jti),
          ),
        )
        .limit(1)
        .all()[0] ?? null
    );
  }

  revokeByJti(tenantId: string, jti: string, nowMs = Date.now()): boolean {
    const res = this.db
      .update(schema.websiteBuilderF23EmbedTokens)
      .set({ revokedAt: nowMs })
      .where(
        and(
          eq(schema.websiteBuilderF23EmbedTokens.tenantId, tenantId),
          eq(schema.websiteBuilderF23EmbedTokens.jti, jti),
          isNull(schema.websiteBuilderF23EmbedTokens.revokedAt),
        ),
      )
      .run();
    return res.changes > 0;
  }

  listByDashboard(
    tenantId: string,
    dashboardId: string,
    limit = 100,
  ): EmbedTokenRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF23EmbedTokens)
      .where(
        and(
          eq(schema.websiteBuilderF23EmbedTokens.tenantId, tenantId),
          eq(schema.websiteBuilderF23EmbedTokens.dashboardId, dashboardId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF23EmbedTokens.createdAt))
      .limit(limit)
      .all();
  }
}

export interface PdfArtifactRow {
  id: string;
  tenantId: string;
  jobId: string;
  title: string;
  pageCount: number;
  byteSize: number;
  pdfSha256: string;
  deterministic: number;
  createdAt: number;
}

export class DrizzlePdfArtifactRepository {
  constructor(private readonly db: ProdDb) {}

  saveArtifact(params: {
    tenantId: string;
    jobId: string;
    title: string;
    pageCount: number;
    byteSize: number;
    pdfSha256: string;
    deterministic?: boolean;
    nowMs?: number;
  }): PdfArtifactRow {
    const row: PdfArtifactRow = {
      id: `pdf_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      jobId: params.jobId,
      title: params.title,
      pageCount: params.pageCount,
      byteSize: params.byteSize,
      pdfSha256: params.pdfSha256,
      deterministic: params.deterministic === false ? 0 : 1,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF24PdfArtifacts).values(row).run();
    return row;
  }

  listByJob(tenantId: string, jobId: string, limit = 100): PdfArtifactRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF24PdfArtifacts)
      .where(
        and(
          eq(schema.websiteBuilderF24PdfArtifacts.tenantId, tenantId),
          eq(schema.websiteBuilderF24PdfArtifacts.jobId, jobId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF24PdfArtifacts.createdAt))
      .limit(limit)
      .all();
  }
}

export interface FlagExposureRow {
  id: string;
  tenantId: string;
  flagKey: string;
  subjectKey: string;
  variant: string;
  bucket: number;
  ruleMatched: string;
  idempotencyKey: string;
  recordedAt: number;
}

export class DrizzleFlagExposureRepository {
  constructor(private readonly db: ProdDb) {}

  recordExposure(params: {
    tenantId: string;
    flagKey: string;
    subjectKey: string;
    variant: string;
    bucket: number;
    ruleMatched: string;
    idempotencyKey: string;
    nowMs?: number;
  }): { row: FlagExposureRow; deduplicated: boolean } {
    const existing = this.db
      .select()
      .from(schema.websiteBuilderF25FlagExposures)
      .where(
        and(
          eq(schema.websiteBuilderF25FlagExposures.tenantId, params.tenantId),
          eq(
            schema.websiteBuilderF25FlagExposures.idempotencyKey,
            params.idempotencyKey,
          ),
        ),
      )
      .limit(1)
      .all()[0];
    if (existing) {
      return { row: existing, deduplicated: true };
    }
    const row: FlagExposureRow = {
      id: `exp_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      flagKey: params.flagKey,
      subjectKey: params.subjectKey,
      variant: params.variant,
      bucket: params.bucket,
      ruleMatched: params.ruleMatched,
      idempotencyKey: params.idempotencyKey,
      recordedAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF25FlagExposures).values(row).run();
    return { row, deduplicated: false };
  }

  listByFlag(
    tenantId: string,
    flagKey: string,
    limit = 500,
  ): FlagExposureRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF25FlagExposures)
      .where(
        and(
          eq(schema.websiteBuilderF25FlagExposures.tenantId, tenantId),
          eq(schema.websiteBuilderF25FlagExposures.flagKey, flagKey),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF25FlagExposures.recordedAt))
      .limit(limit)
      .all();
  }
}

export interface EnterpriseAuditChainRow {
  id: string;
  tenantId: string;
  seqNum: number;
  actorId: string;
  action: string;
  resource: string;
  prevHash: string;
  entryHash: string;
  payloadJson: string;
  createdAt: number;
}

export class DrizzleEnterpriseAuditChainRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    actorId: string;
    action: string;
    resource: string;
    payload: Record<string, unknown>;
    nowMs?: number;
  }): EnterpriseAuditChainRow {
    const latest = this.db
      .select()
      .from(schema.websiteBuilderF27AuditChain)
      .where(eq(schema.websiteBuilderF27AuditChain.tenantId, params.tenantId))
      .orderBy(desc(schema.websiteBuilderF27AuditChain.seqNum))
      .limit(1)
      .all()[0];
    const seqNum = (latest?.seqNum ?? 0) + 1;
    const prevHash = latest?.entryHash ?? "0".repeat(64);
    const createdAt = params.nowMs ?? Date.now();
    const payloadJson = JSON.stringify(params.payload);
    const entryHash = sha256Checksum({
      tenantId: params.tenantId,
      seqNum,
      actorId: params.actorId,
      action: params.action,
      resource: params.resource,
      prevHash,
      payloadJson,
      createdAt,
    });
    const row: EnterpriseAuditChainRow = {
      id: `aud_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      seqNum,
      actorId: params.actorId,
      action: params.action,
      resource: params.resource,
      prevHash,
      entryHash,
      payloadJson,
      createdAt,
    };
    this.db.insert(schema.websiteBuilderF27AuditChain).values(row).run();
    return row;
  }

  listChain(tenantId: string, limit = 500): EnterpriseAuditChainRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF27AuditChain)
      .where(eq(schema.websiteBuilderF27AuditChain.tenantId, tenantId))
      .orderBy(asc(schema.websiteBuilderF27AuditChain.seqNum))
      .limit(limit)
      .all();
  }
}

export interface GraphEdgeRow {
  id: string;
  tenantId: string;
  sourceEntity: string;
  relation: string;
  targetEntity: string;
  weight: number;
  metadataJson: string;
  createdAt: number;
}

export class DrizzleGraphEdgeRepository {
  constructor(private readonly db: ProdDb) {}

  addEdge(params: {
    tenantId: string;
    sourceEntity: string;
    relation: string;
    targetEntity: string;
    weight?: number;
    metadata?: Record<string, unknown>;
    nowMs?: number;
  }): GraphEdgeRow {
    const row: GraphEdgeRow = {
      id: `edge_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      sourceEntity: params.sourceEntity,
      relation: params.relation,
      targetEntity: params.targetEntity,
      weight: params.weight ?? 1.0,
      metadataJson: JSON.stringify(params.metadata ?? {}),
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF28GraphEdges).values(row).run();
    return row;
  }

  listByTenant(tenantId: string, limit = 1000): GraphEdgeRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF28GraphEdges)
      .where(eq(schema.websiteBuilderF28GraphEdges.tenantId, tenantId))
      .orderBy(desc(schema.websiteBuilderF28GraphEdges.createdAt))
      .limit(limit)
      .all();
  }
}

export interface VoiceChunkRow {
  id: string;
  tenantId: string;
  sessionId: string;
  seqNum: number;
  codec: string;
  sampleRate: number;
  durationMs: number;
  chunkSha256: string;
  byteSize: number;
  createdAt: number;
}

export class DrizzleVoiceChunkRepository {
  constructor(private readonly db: ProdDb) {}

  appendChunk(params: {
    tenantId: string;
    sessionId: string;
    seqNum: number;
    codec: string;
    sampleRate: number;
    durationMs: number;
    chunkSha256: string;
    byteSize: number;
    nowMs?: number;
  }): VoiceChunkRow {
    const row: VoiceChunkRow = {
      id: `vchk_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      sessionId: params.sessionId,
      seqNum: params.seqNum,
      codec: params.codec,
      sampleRate: params.sampleRate,
      durationMs: params.durationMs,
      chunkSha256: params.chunkSha256,
      byteSize: params.byteSize,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF29VoiceChunks).values(row).run();
    return row;
  }

  listBySession(
    tenantId: string,
    sessionId: string,
    limit = 500,
  ): VoiceChunkRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF29VoiceChunks)
      .where(
        and(
          eq(schema.websiteBuilderF29VoiceChunks.tenantId, tenantId),
          eq(schema.websiteBuilderF29VoiceChunks.sessionId, sessionId),
        ),
      )
      .orderBy(asc(schema.websiteBuilderF29VoiceChunks.seqNum))
      .limit(limit)
      .all();
  }
}

export interface OcrPageRow {
  id: string;
  tenantId: string;
  jobId: string;
  pageNum: number;
  engineUsed: string;
  confidenceBps: number;
  markdownText: string;
  boxesJson: string;
  pageSha256: string;
  createdAt: number;
}

export class DrizzleOcrPageRepository {
  constructor(private readonly db: ProdDb) {}

  savePage(params: {
    tenantId: string;
    jobId: string;
    pageNum: number;
    engineUsed: string;
    confidenceBps: number;
    markdownText: string;
    boxes: unknown[];
    pageSha256: string;
    nowMs?: number;
  }): OcrPageRow {
    const row: OcrPageRow = {
      id: `ocrp_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      jobId: params.jobId,
      pageNum: params.pageNum,
      engineUsed: params.engineUsed,
      confidenceBps: params.confidenceBps,
      markdownText: params.markdownText,
      boxesJson: JSON.stringify(params.boxes),
      pageSha256: params.pageSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF30OcrPages).values(row).run();
    return row;
  }

  listByJob(tenantId: string, jobId: string, limit = 500): OcrPageRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF30OcrPages)
      .where(
        and(
          eq(schema.websiteBuilderF30OcrPages.tenantId, tenantId),
          eq(schema.websiteBuilderF30OcrPages.jobId, jobId),
        ),
      )
      .orderBy(asc(schema.websiteBuilderF30OcrPages.pageNum))
      .limit(limit)
      .all();
  }
}

// --- Batch 7 (R36-F31..R36-F35) Supporting Repositories ---

export type PluginInvocationRow =
  typeof schema.websiteBuilderF32PluginInvocations.$inferSelect;
export type LocaleEntryRow =
  typeof schema.websiteBuilderF33LocaleEntries.$inferSelect;
export type OfflineMutationRow =
  typeof schema.websiteBuilderF34OfflineMutations.$inferSelect;
export type AutonomousAgentStepRow =
  typeof schema.websiteBuilderF35AgentSteps.$inferSelect;

export class DrizzlePluginInvocationRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    pluginId: string;
    hookName: string;
    capabilityUsed: string;
    durationMs: number;
    status: string;
    outputSha256: string;
    nowMs?: number;
  }): PluginInvocationRow {
    const row: PluginInvocationRow = {
      id: `pinv_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      pluginId: params.pluginId,
      hookName: params.hookName,
      capabilityUsed: params.capabilityUsed,
      durationMs: params.durationMs,
      status: params.status,
      outputSha256: params.outputSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF32PluginInvocations).values(row).run();
    return row;
  }

  listByPlugin(
    tenantId: string,
    pluginId: string,
    limit = 200,
  ): PluginInvocationRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF32PluginInvocations)
      .where(
        and(
          eq(schema.websiteBuilderF32PluginInvocations.tenantId, tenantId),
          eq(schema.websiteBuilderF32PluginInvocations.pluginId, pluginId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF32PluginInvocations.createdAt))
      .limit(limit)
      .all();
  }
}

export class DrizzleLocaleEntryRepository {
  constructor(private readonly db: ProdDb) {}

  upsert(params: {
    tenantId: string;
    bundleId: string;
    locale: string;
    messageKey: string;
    messageValue: string;
    direction: "ltr" | "rtl";
    complianceTag: string | null;
    nowMs?: number;
  }): LocaleEntryRow {
    const now = params.nowMs ?? Date.now();
    const existing = this.db
      .select()
      .from(schema.websiteBuilderF33LocaleEntries)
      .where(
        and(
          eq(schema.websiteBuilderF33LocaleEntries.tenantId, params.tenantId),
          eq(schema.websiteBuilderF33LocaleEntries.bundleId, params.bundleId),
          eq(schema.websiteBuilderF33LocaleEntries.locale, params.locale),
          eq(
            schema.websiteBuilderF33LocaleEntries.messageKey,
            params.messageKey,
          ),
        ),
      )
      .limit(1)
      .all()[0];

    if (existing) {
      const updated: LocaleEntryRow = {
        ...existing,
        messageValue: params.messageValue,
        direction: params.direction,
        complianceTag: params.complianceTag,
        updatedAt: now,
      };
      this.db
        .update(schema.websiteBuilderF33LocaleEntries)
        .set({
          messageValue: updated.messageValue,
          direction: updated.direction,
          complianceTag: updated.complianceTag,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.websiteBuilderF33LocaleEntries.id, existing.id),
            eq(schema.websiteBuilderF33LocaleEntries.tenantId, params.tenantId),
          ),
        )
        .run();
      return updated;
    }

    const row: LocaleEntryRow = {
      id: `i18e_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      bundleId: params.bundleId,
      locale: params.locale,
      messageKey: params.messageKey,
      messageValue: params.messageValue,
      direction: params.direction,
      complianceTag: params.complianceTag,
      updatedAt: now,
    };
    this.db.insert(schema.websiteBuilderF33LocaleEntries).values(row).run();
    return row;
  }

  listByBundleLocale(
    tenantId: string,
    bundleId: string,
    locale: string,
    limit = 500,
  ): LocaleEntryRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF33LocaleEntries)
      .where(
        and(
          eq(schema.websiteBuilderF33LocaleEntries.tenantId, tenantId),
          eq(schema.websiteBuilderF33LocaleEntries.bundleId, bundleId),
          eq(schema.websiteBuilderF33LocaleEntries.locale, locale),
        ),
      )
      .orderBy(asc(schema.websiteBuilderF33LocaleEntries.messageKey))
      .limit(limit)
      .all();
  }
}

export class DrizzleOfflineMutationRepository {
  constructor(private readonly db: ProdDb) {}

  enqueue(params: {
    tenantId: string;
    cursorId: string;
    clientSeq: number;
    operation: string;
    entityPath: string;
    payload: unknown;
    syncStatus: string;
    checksumSha256: string;
    nowMs?: number;
  }): OfflineMutationRow {
    const row: OfflineMutationRow = {
      id: `omut_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      cursorId: params.cursorId,
      clientSeq: params.clientSeq,
      operation: params.operation,
      entityPath: params.entityPath,
      payloadJson: JSON.stringify(params.payload),
      syncStatus: params.syncStatus,
      checksumSha256: params.checksumSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF34OfflineMutations).values(row).run();
    return row;
  }

  listByCursor(
    tenantId: string,
    cursorId: string,
    limit = 500,
  ): OfflineMutationRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF34OfflineMutations)
      .where(
        and(
          eq(schema.websiteBuilderF34OfflineMutations.tenantId, tenantId),
          eq(schema.websiteBuilderF34OfflineMutations.cursorId, cursorId),
        ),
      )
      .orderBy(asc(schema.websiteBuilderF34OfflineMutations.clientSeq))
      .limit(limit)
      .all();
  }

  markSynced(tenantId: string, id: string): OfflineMutationRow | null {
    const existing = this.db
      .select()
      .from(schema.websiteBuilderF34OfflineMutations)
      .where(
        and(
          eq(schema.websiteBuilderF34OfflineMutations.tenantId, tenantId),
          eq(schema.websiteBuilderF34OfflineMutations.id, id),
        ),
      )
      .limit(1)
      .all()[0];
    if (!existing) return null;
    this.db
      .update(schema.websiteBuilderF34OfflineMutations)
      .set({ syncStatus: "synced" })
      .where(
        and(
          eq(schema.websiteBuilderF34OfflineMutations.id, id),
          eq(schema.websiteBuilderF34OfflineMutations.tenantId, tenantId),
        ),
      )
      .run();
    return { ...existing, syncStatus: "synced" };
  }
}

export class DrizzleAutonomousAgentStepRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    runId: string;
    stepNum: number;
    phase: string;
    actionName: string;
    observation: unknown;
    rewardBps: number;
    durationMs: number;
    stepSha256: string;
    nowMs?: number;
  }): AutonomousAgentStepRow {
    const row: AutonomousAgentStepRow = {
      id: `astp_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      runId: params.runId,
      stepNum: params.stepNum,
      phase: params.phase,
      actionName: params.actionName,
      observationJson: JSON.stringify(params.observation),
      rewardBps: params.rewardBps,
      durationMs: params.durationMs,
      stepSha256: params.stepSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF35AgentSteps).values(row).run();
    return row;
  }

  listByRun(
    tenantId: string,
    runId: string,
    limit = 500,
  ): AutonomousAgentStepRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF35AgentSteps)
      .where(
        and(
          eq(schema.websiteBuilderF35AgentSteps.tenantId, tenantId),
          eq(schema.websiteBuilderF35AgentSteps.runId, runId),
        ),
      )
      .orderBy(asc(schema.websiteBuilderF35AgentSteps.stepNum))
      .limit(limit)
      .all();
  }
}

// --- Batch 8 (R36-F36..R36-F40) Supporting Repositories ---

export type ReplicationEventRow =
  typeof schema.websiteBuilderF36ReplicationEvents.$inferSelect;
export type FederationGrantRow =
  typeof schema.websiteBuilderF37FederationGrants.$inferSelect;
export type DesktopConflictRow =
  typeof schema.websiteBuilderF39DesktopConflicts.$inferSelect;
export type PlatformEventRow =
  typeof schema.websiteBuilderF40PlatformEvents.$inferSelect;

export class DrizzleReplicationEventRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    shardId: string;
    sourceRegion: string;
    targetRegion: string;
    lagMs: number;
    status: string;
    payloadSha256: string;
    nowMs?: number;
  }): ReplicationEventRow {
    const row: ReplicationEventRow = {
      id: `rep_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      shardId: params.shardId,
      sourceRegion: params.sourceRegion,
      targetRegion: params.targetRegion,
      lagMs: params.lagMs,
      status: params.status,
      payloadSha256: params.payloadSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF36ReplicationEvents).values(row).run();
    return row;
  }

  listByShard(
    tenantId: string,
    shardId: string,
    limit = 200,
  ): ReplicationEventRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF36ReplicationEvents)
      .where(
        and(
          eq(schema.websiteBuilderF36ReplicationEvents.tenantId, tenantId),
          eq(schema.websiteBuilderF36ReplicationEvents.shardId, shardId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF36ReplicationEvents.createdAt))
      .limit(limit)
      .all();
  }
}

export class DrizzleFederationGrantRepository {
  constructor(private readonly db: ProdDb) {}

  grant(params: {
    tenantId: string;
    linkId: string;
    peerOrgId: string;
    capability: string;
    expiresAt: number;
    grantSha256: string;
    nowMs?: number;
  }): FederationGrantRow {
    const row: FederationGrantRow = {
      id: `fgr_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      linkId: params.linkId,
      peerOrgId: params.peerOrgId,
      capability: params.capability,
      expiresAt: params.expiresAt,
      revokedAt: null,
      grantSha256: params.grantSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF37FederationGrants).values(row).run();
    return row;
  }

  listByLink(
    tenantId: string,
    linkId: string,
    limit = 200,
  ): FederationGrantRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF37FederationGrants)
      .where(
        and(
          eq(schema.websiteBuilderF37FederationGrants.tenantId, tenantId),
          eq(schema.websiteBuilderF37FederationGrants.linkId, linkId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF37FederationGrants.createdAt))
      .limit(limit)
      .all();
  }
}

export class DrizzleDesktopConflictRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    deviceId: string;
    entityPath: string;
    localSeq: number;
    remoteSeq: number;
    resolution: string;
    diffSha256: string;
    nowMs?: number;
  }): DesktopConflictRow {
    const row: DesktopConflictRow = {
      id: `dcf_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      deviceId: params.deviceId,
      entityPath: params.entityPath,
      localSeq: params.localSeq,
      remoteSeq: params.remoteSeq,
      resolution: params.resolution,
      diffSha256: params.diffSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF39DesktopConflicts).values(row).run();
    return row;
  }

  listByDevice(
    tenantId: string,
    deviceId: string,
    limit = 200,
  ): DesktopConflictRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF39DesktopConflicts)
      .where(
        and(
          eq(schema.websiteBuilderF39DesktopConflicts.tenantId, tenantId),
          eq(schema.websiteBuilderF39DesktopConflicts.deviceId, deviceId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF39DesktopConflicts.createdAt))
      .limit(limit)
      .all();
  }
}

export class DrizzlePlatformEventRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    bindingId: string;
    targetRepo: string;
    eventType: string;
    hopMs: number;
    degraded: boolean;
    eventSha256: string;
    nowMs?: number;
  }): PlatformEventRow {
    const row: PlatformEventRow = {
      id: `pev_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      bindingId: params.bindingId,
      targetRepo: params.targetRepo,
      eventType: params.eventType,
      hopMs: params.hopMs,
      degraded: params.degraded ? 1 : 0,
      eventSha256: params.eventSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF40PlatformEvents).values(row).run();
    return row;
  }

  listByBinding(
    tenantId: string,
    bindingId: string,
    limit = 200,
  ): PlatformEventRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF40PlatformEvents)
      .where(
        and(
          eq(schema.websiteBuilderF40PlatformEvents.tenantId, tenantId),
          eq(schema.websiteBuilderF40PlatformEvents.bindingId, bindingId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF40PlatformEvents.createdAt))
      .limit(limit)
      .all();
  }
}

// --- Batch 9 (R36-F41..R36-F45) Relational Repositories ---

export interface WorkspaceEntryRow {
  id: string;
  tenantId: string;
  workspaceId: string;
  relativePath: string;
  sizeBytes: number;
  contentSha256: string;
  permissionScope: string;
  createdAt: number;
}

export class DrizzleWorkspaceEntryRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    workspaceId: string;
    relativePath: string;
    sizeBytes: number;
    contentSha256: string;
    permissionScope: string;
    nowMs?: number;
  }): WorkspaceEntryRow {
    const row: WorkspaceEntryRow = {
      id: `wse_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      workspaceId: params.workspaceId,
      relativePath: params.relativePath,
      sizeBytes: params.sizeBytes,
      contentSha256: params.contentSha256,
      permissionScope: params.permissionScope,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF41WorkspaceEntries).values(row).run();
    return row;
  }

  listByWorkspace(
    tenantId: string,
    workspaceId: string,
    limit = 200,
  ): WorkspaceEntryRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF41WorkspaceEntries)
      .where(
        and(
          eq(schema.websiteBuilderF41WorkspaceEntries.tenantId, tenantId),
          eq(schema.websiteBuilderF41WorkspaceEntries.workspaceId, workspaceId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF41WorkspaceEntries.createdAt))
      .limit(limit)
      .all();
  }
}

export interface SandboxRunRow {
  id: string;
  tenantId: string;
  sandboxId: string;
  runtime: string;
  fallbackUsed: number;
  startupMs: number;
  exitCode: number;
  logSha256: string;
  createdAt: number;
}

export class DrizzleSandboxRunRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    sandboxId: string;
    runtime: string;
    fallbackUsed: boolean;
    startupMs: number;
    exitCode: number;
    logSha256: string;
    nowMs?: number;
  }): SandboxRunRow {
    const row: SandboxRunRow = {
      id: `sbr_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      sandboxId: params.sandboxId,
      runtime: params.runtime,
      fallbackUsed: params.fallbackUsed ? 1 : 0,
      startupMs: params.startupMs,
      exitCode: params.exitCode,
      logSha256: params.logSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF42SandboxRuns).values(row).run();
    return row;
  }

  listBySandbox(
    tenantId: string,
    sandboxId: string,
    limit = 200,
  ): SandboxRunRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF42SandboxRuns)
      .where(
        and(
          eq(schema.websiteBuilderF42SandboxRuns.tenantId, tenantId),
          eq(schema.websiteBuilderF42SandboxRuns.sandboxId, sandboxId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF42SandboxRuns.createdAt))
      .limit(limit)
      .all();
  }
}

export interface OfflineGenRunRow {
  id: string;
  tenantId: string;
  profileId: string;
  modelId: string;
  promptSha256: string;
  outputSha256: string;
  latencyMs: number;
  schemaValid: number;
  egressBlocked: number;
  createdAt: number;
}

export class DrizzleOfflineGenRunRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    profileId: string;
    modelId: string;
    promptSha256: string;
    outputSha256: string;
    latencyMs: number;
    schemaValid: boolean;
    egressBlocked: boolean;
    nowMs?: number;
  }): OfflineGenRunRow {
    const row: OfflineGenRunRow = {
      id: `ogr_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      profileId: params.profileId,
      modelId: params.modelId,
      promptSha256: params.promptSha256,
      outputSha256: params.outputSha256,
      latencyMs: params.latencyMs,
      schemaValid: params.schemaValid ? 1 : 0,
      egressBlocked: params.egressBlocked ? 1 : 0,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF43GenerationRuns).values(row).run();
    return row;
  }

  listByProfile(
    tenantId: string,
    profileId: string,
    limit = 200,
  ): OfflineGenRunRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF43GenerationRuns)
      .where(
        and(
          eq(schema.websiteBuilderF43GenerationRuns.tenantId, tenantId),
          eq(schema.websiteBuilderF43GenerationRuns.profileId, profileId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF43GenerationRuns.createdAt))
      .limit(limit)
      .all();
  }
}

export interface CostEstimateRow {
  id: string;
  tenantId: string;
  budgetId: string;
  modelId: string;
  estimatedTokens: number;
  actualTokens: number;
  estimatedCostUsd: string;
  actualCostUsd: string;
  driftPct: string;
  estimateSha256: string;
  createdAt: number;
}

export class DrizzleCostEstimateRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    budgetId: string;
    modelId: string;
    estimatedTokens: number;
    actualTokens: number;
    estimatedCostUsd: string;
    actualCostUsd: string;
    driftPct: string;
    estimateSha256: string;
    nowMs?: number;
  }): CostEstimateRow {
    const row: CostEstimateRow = {
      id: `ces_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      budgetId: params.budgetId,
      modelId: params.modelId,
      estimatedTokens: params.estimatedTokens,
      actualTokens: params.actualTokens,
      estimatedCostUsd: params.estimatedCostUsd,
      actualCostUsd: params.actualCostUsd,
      driftPct: params.driftPct,
      estimateSha256: params.estimateSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF44CostEstimates).values(row).run();
    return row;
  }

  listByBudget(
    tenantId: string,
    budgetId: string,
    limit = 200,
  ): CostEstimateRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF44CostEstimates)
      .where(
        and(
          eq(schema.websiteBuilderF44CostEstimates.tenantId, tenantId),
          eq(schema.websiteBuilderF44CostEstimates.budgetId, budgetId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF44CostEstimates.createdAt))
      .limit(limit)
      .all();
  }
}

export interface PatchOperationRow {
  id: string;
  tenantId: string;
  patcherId: string;
  filePath: string;
  matchTier: string;
  originalTokens: number;
  patchedTokens: number;
  reductionPct: string;
  diffSha256: string;
  createdAt: number;
}

export class DrizzlePatchOperationRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    patcherId: string;
    filePath: string;
    matchTier: string;
    originalTokens: number;
    patchedTokens: number;
    reductionPct: string;
    diffSha256: string;
    nowMs?: number;
  }): PatchOperationRow {
    const row: PatchOperationRow = {
      id: `pop_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      patcherId: params.patcherId,
      filePath: params.filePath,
      matchTier: params.matchTier,
      originalTokens: params.originalTokens,
      patchedTokens: params.patchedTokens,
      reductionPct: params.reductionPct,
      diffSha256: params.diffSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF45PatchOperations).values(row).run();
    return row;
  }

  listByPatcher(
    tenantId: string,
    patcherId: string,
    limit = 200,
  ): PatchOperationRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF45PatchOperations)
      .where(
        and(
          eq(schema.websiteBuilderF45PatchOperations.tenantId, tenantId),
          eq(schema.websiteBuilderF45PatchOperations.patcherId, patcherId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF45PatchOperations.createdAt))
      .limit(limit)
      .all();
  }
}

export interface ContextPackRow {
  id: string;
  tenantId: string;
  repoMapId: string;
  queryText: string;
  totalFiles: number;
  selectedFiles: number;
  tokenBudget: number;
  usedTokens: number;
  fallbackUsed: number;
  latencyMs: number;
  packSha256: string;
  createdAt: number;
}

export class DrizzleContextPackRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    repoMapId: string;
    queryText: string;
    totalFiles: number;
    selectedFiles: number;
    tokenBudget: number;
    usedTokens: number;
    fallbackUsed: boolean;
    latencyMs: number;
    packSha256: string;
    nowMs?: number;
  }): ContextPackRow {
    const row: ContextPackRow = {
      id: `cpk_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      repoMapId: params.repoMapId,
      queryText: params.queryText,
      totalFiles: params.totalFiles,
      selectedFiles: params.selectedFiles,
      tokenBudget: params.tokenBudget,
      usedTokens: params.usedTokens,
      fallbackUsed: params.fallbackUsed ? 1 : 0,
      latencyMs: params.latencyMs,
      packSha256: params.packSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF46ContextPacks).values(row).run();
    return row;
  }

  listByRepoMap(
    tenantId: string,
    repoMapId: string,
    limit = 200,
  ): ContextPackRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF46ContextPacks)
      .where(
        and(
          eq(schema.websiteBuilderF46ContextPacks.tenantId, tenantId),
          eq(schema.websiteBuilderF46ContextPacks.repoMapId, repoMapId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF46ContextPacks.createdAt))
      .limit(limit)
      .all();
  }
}

export interface CheckpointSnapshotRow {
  id: string;
  tenantId: string;
  timelineId: string;
  parentSnapshotId: string | null;
  shadowRef: string;
  label: string;
  fileCount: number;
  rawBytes: number;
  deltaBytes: number;
  treeSha256: string;
  restoreLatencyMs: number;
  createdAt: number;
}

export class DrizzleCheckpointSnapshotRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    timelineId: string;
    parentSnapshotId?: string | null;
    shadowRef: string;
    label: string;
    fileCount: number;
    rawBytes: number;
    deltaBytes: number;
    treeSha256: string;
    restoreLatencyMs?: number;
    nowMs?: number;
  }): CheckpointSnapshotRow {
    const row: CheckpointSnapshotRow = {
      id: `chk_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      timelineId: params.timelineId,
      parentSnapshotId: params.parentSnapshotId ?? null,
      shadowRef: params.shadowRef,
      label: params.label,
      fileCount: params.fileCount,
      rawBytes: params.rawBytes,
      deltaBytes: params.deltaBytes,
      treeSha256: params.treeSha256,
      restoreLatencyMs: params.restoreLatencyMs ?? 0,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db
      .insert(schema.websiteBuilderF47CheckpointSnapshots)
      .values(row)
      .run();
    return row;
  }

  getById(tenantId: string, snapshotId: string): CheckpointSnapshotRow | null {
    const rows = this.db
      .select()
      .from(schema.websiteBuilderF47CheckpointSnapshots)
      .where(
        and(
          eq(schema.websiteBuilderF47CheckpointSnapshots.tenantId, tenantId),
          eq(schema.websiteBuilderF47CheckpointSnapshots.id, snapshotId),
        ),
      )
      .limit(1)
      .all();
    return rows[0] ?? null;
  }

  listByTimeline(
    tenantId: string,
    timelineId: string,
    limit = 200,
  ): CheckpointSnapshotRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF47CheckpointSnapshots)
      .where(
        and(
          eq(schema.websiteBuilderF47CheckpointSnapshots.tenantId, tenantId),
          eq(
            schema.websiteBuilderF47CheckpointSnapshots.timelineId,
            timelineId,
          ),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF47CheckpointSnapshots.createdAt))
      .limit(limit)
      .all();
  }
}

export interface VariantRaceRow {
  id: string;
  tenantId: string;
  racerId: string;
  promptSha256: string;
  variantCount: number;
  winnerModel: string;
  winnerScore: number;
  draftModeUsed: number;
  latencyMs: number;
  raceSha256: string;
  createdAt: number;
}

export class DrizzleVariantRaceRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    racerId: string;
    promptSha256: string;
    variantCount: number;
    winnerModel: string;
    winnerScore: number;
    draftModeUsed: boolean;
    latencyMs: number;
    raceSha256: string;
    nowMs?: number;
  }): VariantRaceRow {
    const row: VariantRaceRow = {
      id: `vrc_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      racerId: params.racerId,
      promptSha256: params.promptSha256,
      variantCount: params.variantCount,
      winnerModel: params.winnerModel,
      winnerScore: params.winnerScore,
      draftModeUsed: params.draftModeUsed ? 1 : 0,
      latencyMs: params.latencyMs,
      raceSha256: params.raceSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF48VariantRaces).values(row).run();
    return row;
  }

  listByRacer(
    tenantId: string,
    racerId: string,
    limit = 200,
  ): VariantRaceRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF48VariantRaces)
      .where(
        and(
          eq(schema.websiteBuilderF48VariantRaces.tenantId, tenantId),
          eq(schema.websiteBuilderF48VariantRaces.racerId, racerId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF48VariantRaces.createdAt))
      .limit(limit)
      .all();
  }
}

export interface SchemaMigrationRow {
  id: string;
  tenantId: string;
  designerId: string;
  migrationName: string;
  destructiveBlocked: number;
  backupDumpSha256: string;
  sqlSha256: string;
  applied: number;
  latencyMs: number;
  createdAt: number;
}

export class DrizzleSchemaMigrationRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    designerId: string;
    migrationName: string;
    destructiveBlocked: boolean;
    backupDumpSha256: string;
    sqlSha256: string;
    applied: boolean;
    latencyMs: number;
    nowMs?: number;
  }): SchemaMigrationRow {
    const row: SchemaMigrationRow = {
      id: `smg_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      designerId: params.designerId,
      migrationName: params.migrationName,
      destructiveBlocked: params.destructiveBlocked ? 1 : 0,
      backupDumpSha256: params.backupDumpSha256,
      sqlSha256: params.sqlSha256,
      applied: params.applied ? 1 : 0,
      latencyMs: params.latencyMs,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF49SchemaMigrations).values(row).run();
    return row;
  }

  listByDesigner(
    tenantId: string,
    designerId: string,
    limit = 200,
  ): SchemaMigrationRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF49SchemaMigrations)
      .where(
        and(
          eq(schema.websiteBuilderF49SchemaMigrations.tenantId, tenantId),
          eq(schema.websiteBuilderF49SchemaMigrations.designerId, designerId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF49SchemaMigrations.createdAt))
      .limit(limit)
      .all();
  }
}

export interface ScaffoldRunRow {
  id: string;
  tenantId: string;
  packId: string;
  authProvider: string;
  billingProvider: string;
  filesGenerated: number;
  owaspChecksPassed: number;
  webhookVerified: number;
  latencyMs: number;
  manifestSha256: string;
  createdAt: number;
}

export class DrizzleScaffoldRunRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    packId: string;
    authProvider: string;
    billingProvider: string;
    filesGenerated: number;
    owaspChecksPassed: number;
    webhookVerified: boolean;
    latencyMs: number;
    manifestSha256: string;
    nowMs?: number;
  }): ScaffoldRunRow {
    const row: ScaffoldRunRow = {
      id: `scr_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      packId: params.packId,
      authProvider: params.authProvider,
      billingProvider: params.billingProvider,
      filesGenerated: params.filesGenerated,
      owaspChecksPassed: params.owaspChecksPassed,
      webhookVerified: params.webhookVerified ? 1 : 0,
      latencyMs: params.latencyMs,
      manifestSha256: params.manifestSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF50ScaffoldRuns).values(row).run();
    return row;
  }

  listByPack(tenantId: string, packId: string, limit = 200): ScaffoldRunRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF50ScaffoldRuns)
      .where(
        and(
          eq(schema.websiteBuilderF50ScaffoldRuns.tenantId, tenantId),
          eq(schema.websiteBuilderF50ScaffoldRuns.packId, packId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF50ScaffoldRuns.createdAt))
      .limit(limit)
      .all();
  }
}

export interface TraceEventRow {
  id: string;
  tenantId: string;
  debuggerId: string;
  method: string;
  routePath: string;
  statusCode: number;
  secretsMasked: number;
  autofixSuggested: number;
  latencyMs: number;
  traceSha256: string;
  createdAt: number;
}

export class DrizzleTraceEventRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    debuggerId: string;
    method: string;
    routePath: string;
    statusCode: number;
    secretsMasked: number;
    autofixSuggested: boolean;
    latencyMs: number;
    traceSha256: string;
    nowMs?: number;
  }): TraceEventRow {
    const row: TraceEventRow = {
      id: `trc_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      debuggerId: params.debuggerId,
      method: params.method,
      routePath: params.routePath,
      statusCode: params.statusCode,
      secretsMasked: params.secretsMasked,
      autofixSuggested: params.autofixSuggested ? 1 : 0,
      latencyMs: params.latencyMs,
      traceSha256: params.traceSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF51TraceEvents).values(row).run();
    return row;
  }

  listByDebugger(
    tenantId: string,
    debuggerId: string,
    limit = 200,
  ): TraceEventRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF51TraceEvents)
      .where(
        and(
          eq(schema.websiteBuilderF51TraceEvents.tenantId, tenantId),
          eq(schema.websiteBuilderF51TraceEvents.debuggerId, debuggerId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF51TraceEvents.createdAt))
      .limit(limit)
      .all();
  }
}

export interface SecretScanRow {
  id: string;
  tenantId: string;
  vaultId: string;
  filesScanned: number;
  leaksDetected: number;
  missingEnvKeys: number;
  blocked: number;
  scanSha256: string;
  createdAt: number;
}

export class DrizzleSecretScanRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    vaultId: string;
    filesScanned: number;
    leaksDetected: number;
    missingEnvKeys: number;
    blocked: boolean;
    scanSha256: string;
    nowMs?: number;
  }): SecretScanRow {
    const row: SecretScanRow = {
      id: `scn_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      vaultId: params.vaultId,
      filesScanned: params.filesScanned,
      leaksDetected: params.leaksDetected,
      missingEnvKeys: params.missingEnvKeys,
      blocked: params.blocked ? 1 : 0,
      scanSha256: params.scanSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF52SecretScans).values(row).run();
    return row;
  }

  listByVault(tenantId: string, vaultId: string, limit = 200): SecretScanRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF52SecretScans)
      .where(
        and(
          eq(schema.websiteBuilderF52SecretScans.tenantId, tenantId),
          eq(schema.websiteBuilderF52SecretScans.vaultId, vaultId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF52SecretScans.createdAt))
      .limit(limit)
      .all();
  }
}

export interface ConnectorHookRow {
  id: string;
  tenantId: string;
  wizardId: string;
  provider: string;
  proxyWrapped: number;
  operationsCount: number;
  latencyMs: number;
  hookSha256: string;
  createdAt: number;
}

export class DrizzleConnectorHookRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    wizardId: string;
    provider: string;
    proxyWrapped: boolean;
    operationsCount: number;
    latencyMs: number;
    hookSha256: string;
    nowMs?: number;
  }): ConnectorHookRow {
    const row: ConnectorHookRow = {
      id: `chk_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      wizardId: params.wizardId,
      provider: params.provider,
      proxyWrapped: params.proxyWrapped ? 1 : 0,
      operationsCount: params.operationsCount,
      latencyMs: params.latencyMs,
      hookSha256: params.hookSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF53ConnectorHooks).values(row).run();
    return row;
  }

  listByWizard(
    tenantId: string,
    wizardId: string,
    limit = 200,
  ): ConnectorHookRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF53ConnectorHooks)
      .where(
        and(
          eq(schema.websiteBuilderF53ConnectorHooks.tenantId, tenantId),
          eq(schema.websiteBuilderF53ConnectorHooks.wizardId, wizardId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF53ConnectorHooks.createdAt))
      .limit(limit)
      .all();
  }
}

export interface IslandSyncRow {
  id: string;
  tenantId: string;
  bridgeId: string;
  componentName: string;
  direction: string;
  propParityPct: number;
  scopedLayerApplied: number;
  manifestSha256: string;
  createdAt: number;
}

export class DrizzleIslandSyncRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    bridgeId: string;
    componentName: string;
    direction: string;
    propParityPct: number;
    scopedLayerApplied: boolean;
    manifestSha256: string;
    nowMs?: number;
  }): IslandSyncRow {
    const row: IslandSyncRow = {
      id: `isl_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      bridgeId: params.bridgeId,
      componentName: params.componentName,
      direction: params.direction,
      propParityPct: params.propParityPct,
      scopedLayerApplied: params.scopedLayerApplied ? 1 : 0,
      manifestSha256: params.manifestSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF54IslandSyncs).values(row).run();
    return row;
  }

  listByBridge(
    tenantId: string,
    bridgeId: string,
    limit = 200,
  ): IslandSyncRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF54IslandSyncs)
      .where(
        and(
          eq(schema.websiteBuilderF54IslandSyncs.tenantId, tenantId),
          eq(schema.websiteBuilderF54IslandSyncs.bridgeId, bridgeId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF54IslandSyncs.createdAt))
      .limit(limit)
      .all();
  }
}

export interface StyleOverrideRow {
  id: string;
  tenantId: string;
  inspectorId: string;
  filePath: string;
  elementSelector: string;
  llmTokensUsed: number;
  classesPatched: number;
  patchSha256: string;
  createdAt: number;
}

export class DrizzleStyleOverrideRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    inspectorId: string;
    filePath: string;
    elementSelector: string;
    llmTokensUsed: number;
    classesPatched: number;
    patchSha256: string;
    nowMs?: number;
  }): StyleOverrideRow {
    const row: StyleOverrideRow = {
      id: `sty_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      inspectorId: params.inspectorId,
      filePath: params.filePath,
      elementSelector: params.elementSelector,
      llmTokensUsed: params.llmTokensUsed,
      classesPatched: params.classesPatched,
      patchSha256: params.patchSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF55StyleOverrides).values(row).run();
    return row;
  }

  listByInspector(
    tenantId: string,
    inspectorId: string,
    limit = 200,
  ): StyleOverrideRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF55StyleOverrides)
      .where(
        and(
          eq(schema.websiteBuilderF55StyleOverrides.tenantId, tenantId),
          eq(schema.websiteBuilderF55StyleOverrides.inspectorId, inspectorId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF55StyleOverrides.createdAt))
      .limit(limit)
      .all();
  }
}

export interface BrandAssetRenderRow {
  id: string;
  tenantId: string;
  slotId: string;
  assetKind: string;
  provider: string;
  brokenUrlsCount: number;
  degradedFallback: number;
  latencyMs: number;
  assetSha256: string;
  createdAt: number;
}

export class DrizzleBrandAssetRenderRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    slotId: string;
    assetKind: string;
    provider: string;
    brokenUrlsCount: number;
    degradedFallback: boolean;
    latencyMs: number;
    assetSha256: string;
    nowMs?: number;
  }): BrandAssetRenderRow {
    const row: BrandAssetRenderRow = {
      id: `ast_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      slotId: params.slotId,
      assetKind: params.assetKind,
      provider: params.provider,
      brokenUrlsCount: params.brokenUrlsCount,
      degradedFallback: params.degradedFallback ? 1 : 0,
      latencyMs: params.latencyMs,
      assetSha256: params.assetSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF56AssetRenders).values(row).run();
    return row;
  }

  listBySlot(
    tenantId: string,
    slotId: string,
    limit = 200,
  ): BrandAssetRenderRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF56AssetRenders)
      .where(
        and(
          eq(schema.websiteBuilderF56AssetRenders.tenantId, tenantId),
          eq(schema.websiteBuilderF56AssetRenders.slotId, slotId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF56AssetRenders.createdAt))
      .limit(limit)
      .all();
  }
}

export interface DesignSystemAuditRow {
  id: string;
  tenantId: string;
  kitId: string;
  kitPreset: string;
  componentReusePct: number;
  hallucinatedPropsCount: number;
  dtcgViolationsCount: number;
  passed: number;
  auditSha256: string;
  createdAt: number;
}

export class DrizzleDesignSystemAuditRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    kitId: string;
    kitPreset: string;
    componentReusePct: number;
    hallucinatedPropsCount: number;
    dtcgViolationsCount: number;
    passed: boolean;
    auditSha256: string;
    nowMs?: number;
  }): DesignSystemAuditRow {
    const row: DesignSystemAuditRow = {
      id: `dsa_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      kitId: params.kitId,
      kitPreset: params.kitPreset,
      componentReusePct: params.componentReusePct,
      hallucinatedPropsCount: params.hallucinatedPropsCount,
      dtcgViolationsCount: params.dtcgViolationsCount,
      passed: params.passed ? 1 : 0,
      auditSha256: params.auditSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF57TokenAudits).values(row).run();
    return row;
  }

  listByKit(
    tenantId: string,
    kitId: string,
    limit = 200,
  ): DesignSystemAuditRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF57TokenAudits)
      .where(
        and(
          eq(schema.websiteBuilderF57TokenAudits.tenantId, tenantId),
          eq(schema.websiteBuilderF57TokenAudits.kitId, kitId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF57TokenAudits.createdAt))
      .limit(limit)
      .all();
  }
}

export interface BuildHealRunRow {
  id: string;
  tenantId: string;
  healerId: string;
  diagnosticSource: string;
  attemptNumber: number;
  errorsDetected: number;
  errorsFixed: number;
  rolledBack: number;
  latencyMs: number;
  healSha256: string;
  createdAt: number;
}

export class DrizzleBuildHealRunRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    healerId: string;
    diagnosticSource: string;
    attemptNumber: number;
    errorsDetected: number;
    errorsFixed: number;
    rolledBack: boolean;
    latencyMs: number;
    healSha256: string;
    nowMs?: number;
  }): BuildHealRunRow {
    const row: BuildHealRunRow = {
      id: `hlr_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      healerId: params.healerId,
      diagnosticSource: params.diagnosticSource,
      attemptNumber: params.attemptNumber,
      errorsDetected: params.errorsDetected,
      errorsFixed: params.errorsFixed,
      rolledBack: params.rolledBack ? 1 : 0,
      latencyMs: params.latencyMs,
      healSha256: params.healSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF58HealRuns).values(row).run();
    return row;
  }

  listByHealer(
    tenantId: string,
    healerId: string,
    limit = 200,
  ): BuildHealRunRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF58HealRuns)
      .where(
        and(
          eq(schema.websiteBuilderF58HealRuns.tenantId, tenantId),
          eq(schema.websiteBuilderF58HealRuns.healerId, healerId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF58HealRuns.createdAt))
      .limit(limit)
      .all();
  }
}

export interface PlaywrightE2eRunRow {
  id: string;
  tenantId: string;
  guardId: string;
  mode: string;
  routesTested: number;
  consoleErrorsCaught: number;
  network5xxCaught: number;
  passed: number;
  latencyMs: number;
  runSha256: string;
  createdAt: number;
}

export class DrizzlePlaywrightE2eRunRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    guardId: string;
    mode: string;
    routesTested: number;
    consoleErrorsCaught: number;
    network5xxCaught: number;
    passed: boolean;
    latencyMs: number;
    runSha256: string;
    nowMs?: number;
  }): PlaywrightE2eRunRow {
    const row: PlaywrightE2eRunRow = {
      id: `e2e_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      guardId: params.guardId,
      mode: params.mode,
      routesTested: params.routesTested,
      consoleErrorsCaught: params.consoleErrorsCaught,
      network5xxCaught: params.network5xxCaught,
      passed: params.passed ? 1 : 0,
      latencyMs: params.latencyMs,
      runSha256: params.runSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF59E2eRuns).values(row).run();
    return row;
  }

  listByGuard(
    tenantId: string,
    guardId: string,
    limit = 200,
  ): PlaywrightE2eRunRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF59E2eRuns)
      .where(
        and(
          eq(schema.websiteBuilderF59E2eRuns.tenantId, tenantId),
          eq(schema.websiteBuilderF59E2eRuns.guardId, guardId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF59E2eRuns.createdAt))
      .limit(limit)
      .all();
  }
}

export interface WcagAuditRow {
  id: string;
  tenantId: string;
  auditorId: string;
  viewportWidth: number;
  contrastFailures: number;
  ariaViolations: number;
  horizontalOverflowPx: number;
  wcagLevel: string;
  passed: number;
  auditSha256: string;
  createdAt: number;
}

export class DrizzleWcagAuditRepository {
  constructor(private readonly db: ProdDb) {}

  append(params: {
    tenantId: string;
    auditorId: string;
    viewportWidth: number;
    contrastFailures: number;
    ariaViolations: number;
    horizontalOverflowPx: number;
    wcagLevel: string;
    passed: boolean;
    auditSha256: string;
    nowMs?: number;
  }): WcagAuditRow {
    const row: WcagAuditRow = {
      id: `wcg_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      auditorId: params.auditorId,
      viewportWidth: params.viewportWidth,
      contrastFailures: params.contrastFailures,
      ariaViolations: params.ariaViolations,
      horizontalOverflowPx: params.horizontalOverflowPx,
      wcagLevel: params.wcagLevel,
      passed: params.passed ? 1 : 0,
      auditSha256: params.auditSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF60WcagAudits).values(row).run();
    return row;
  }

  listByAuditor(
    tenantId: string,
    auditorId: string,
    limit = 200,
  ): WcagAuditRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF60WcagAudits)
      .where(
        and(
          eq(schema.websiteBuilderF60WcagAudits.tenantId, tenantId),
          eq(schema.websiteBuilderF60WcagAudits.auditorId, auditorId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF60WcagAudits.createdAt))
      .limit(limit)
      .all();
  }
}

// --- Batch 13 Ledger Repositories (R36-F61..R36-F65) ---

export interface SeedRunRow {
  id: string;
  tenantId: string;
  generatorId: string;
  targetTable: string;
  rowsGenerated: number;
  schemaIntrospected: number;
  piiDetectedCount: number;
  latencyMs: number;
  seedSha256: string;
  createdAt: number;
}

export class DrizzleSeedRunRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    generatorId: string;
    targetTable: string;
    rowsGenerated: number;
    schemaIntrospected: boolean;
    piiDetectedCount: number;
    latencyMs: number;
    seedSha256: string;
    nowMs?: number;
  }): SeedRunRow {
    const row: SeedRunRow = {
      id: `srun_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      generatorId: params.generatorId,
      targetTable: params.targetTable,
      rowsGenerated: params.rowsGenerated,
      schemaIntrospected: params.schemaIntrospected ? 1 : 0,
      piiDetectedCount: params.piiDetectedCount,
      latencyMs: params.latencyMs,
      seedSha256: params.seedSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF61SeedRuns).values(row).run();
    return row;
  }

  listByGenerator(
    tenantId: string,
    generatorId: string,
    limit = 200,
  ): SeedRunRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF61SeedRuns)
      .where(
        and(
          eq(schema.websiteBuilderF61SeedRuns.tenantId, tenantId),
          eq(schema.websiteBuilderF61SeedRuns.generatorId, generatorId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF61SeedRuns.createdAt))
      .limit(limit)
      .all();
  }
}

export interface PrdRevisionRow {
  id: string;
  tenantId: string;
  plannerId: string;
  nodeCount: number;
  edgeCount: number;
  buildNowTriggered: number;
  markdownBytes: number;
  specSha256: string;
  createdAt: number;
}

export class DrizzlePrdRevisionRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    plannerId: string;
    nodeCount: number;
    edgeCount: number;
    buildNowTriggered: boolean;
    markdownBytes: number;
    specSha256: string;
    nowMs?: number;
  }): PrdRevisionRow {
    const row: PrdRevisionRow = {
      id: `prev_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      plannerId: params.plannerId,
      nodeCount: params.nodeCount,
      edgeCount: params.edgeCount,
      buildNowTriggered: params.buildNowTriggered ? 1 : 0,
      markdownBytes: params.markdownBytes,
      specSha256: params.specSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF62PrdRevisions).values(row).run();
    return row;
  }

  listByPlanner(
    tenantId: string,
    plannerId: string,
    limit = 200,
  ): PrdRevisionRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF62PrdRevisions)
      .where(
        and(
          eq(schema.websiteBuilderF62PrdRevisions.tenantId, tenantId),
          eq(schema.websiteBuilderF62PrdRevisions.plannerId, plannerId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF62PrdRevisions.createdAt))
      .limit(limit)
      .all();
  }
}

export interface CrdtOpRow {
  id: string;
  tenantId: string;
  sessionId: string;
  actorId: string;
  opType: string;
  turnLockState: string;
  clockTick: number;
  latencyMs: number;
  stateSha256: string;
  createdAt: number;
}

export class DrizzleCrdtOpRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    sessionId: string;
    actorId: string;
    opType: string;
    turnLockState: string;
    clockTick: number;
    latencyMs: number;
    stateSha256: string;
    nowMs?: number;
  }): CrdtOpRow {
    const row: CrdtOpRow = {
      id: `cop_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      sessionId: params.sessionId,
      actorId: params.actorId,
      opType: params.opType,
      turnLockState: params.turnLockState,
      clockTick: params.clockTick,
      latencyMs: params.latencyMs,
      stateSha256: params.stateSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF63CrdtOps).values(row).run();
    return row;
  }

  listBySession(tenantId: string, sessionId: string, limit = 200): CrdtOpRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF63CrdtOps)
      .where(
        and(
          eq(schema.websiteBuilderF63CrdtOps.tenantId, tenantId),
          eq(schema.websiteBuilderF63CrdtOps.sessionId, sessionId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF63CrdtOps.createdAt))
      .limit(limit)
      .all();
  }
}

export interface AdminQueryRow {
  id: string;
  tenantId: string;
  drawerId: string;
  actorId: string;
  targetTable: string;
  operation: string;
  rowsAffected: number;
  parameterized: number;
  latencyMs: number;
  querySha256: string;
  createdAt: number;
}

export class DrizzleAdminQueryRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    drawerId: string;
    actorId: string;
    targetTable: string;
    operation: string;
    rowsAffected: number;
    parameterized: boolean;
    latencyMs: number;
    querySha256: string;
    nowMs?: number;
  }): AdminQueryRow {
    const row: AdminQueryRow = {
      id: `admq_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      drawerId: params.drawerId,
      actorId: params.actorId,
      targetTable: params.targetTable,
      operation: params.operation,
      rowsAffected: params.rowsAffected,
      parameterized: params.parameterized ? 1 : 0,
      latencyMs: params.latencyMs,
      querySha256: params.querySha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF64AdminQueries).values(row).run();
    return row;
  }

  listByDrawer(
    tenantId: string,
    drawerId: string,
    limit = 200,
  ): AdminQueryRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF64AdminQueries)
      .where(
        and(
          eq(schema.websiteBuilderF64AdminQueries.tenantId, tenantId),
          eq(schema.websiteBuilderF64AdminQueries.drawerId, drawerId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF64AdminQueries.createdAt))
      .limit(limit)
      .all();
  }
}

export interface PreviewAccessRow {
  id: string;
  tenantId: string;
  linkId: string;
  accessMode: string;
  allowed: number;
  reason: string;
  tokenSha256: string;
  createdAt: number;
}

export class DrizzlePreviewAccessRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    linkId: string;
    accessMode: string;
    allowed: boolean;
    reason: string;
    tokenSha256: string;
    nowMs?: number;
  }): PreviewAccessRow {
    const row: PreviewAccessRow = {
      id: `pacc_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      linkId: params.linkId,
      accessMode: params.accessMode,
      allowed: params.allowed ? 1 : 0,
      reason: params.reason,
      tokenSha256: params.tokenSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF65PreviewAccesses).values(row).run();
    return row;
  }

  listByLink(
    tenantId: string,
    linkId: string,
    limit = 200,
  ): PreviewAccessRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF65PreviewAccesses)
      .where(
        and(
          eq(schema.websiteBuilderF65PreviewAccesses.tenantId, tenantId),
          eq(schema.websiteBuilderF65PreviewAccesses.linkId, linkId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF65PreviewAccesses.createdAt))
      .limit(limit)
      .all();
  }
}

// --- Batch 14 Ledger Repositories (R36-F66..R36-F70) ---

export interface PrSyncRunRow {
  id: string;
  tenantId: string;
  syncId: string;
  branchName: string;
  filesChanged: number;
  rebaseMode: string;
  cleanDiff: number;
  diffSha256: string;
  createdAt: number;
}

export class DrizzlePrSyncRunRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    syncId: string;
    branchName: string;
    filesChanged: number;
    rebaseMode: string;
    cleanDiff: boolean;
    diffSha256: string;
    nowMs?: number;
  }): PrSyncRunRow {
    const row: PrSyncRunRow = {
      id: `prsr_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      syncId: params.syncId,
      branchName: params.branchName,
      filesChanged: params.filesChanged,
      rebaseMode: params.rebaseMode,
      cleanDiff: params.cleanDiff ? 1 : 0,
      diffSha256: params.diffSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF66PrSyncRuns).values(row).run();
    return row;
  }

  listBySync(tenantId: string, syncId: string, limit = 200): PrSyncRunRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF66PrSyncRuns)
      .where(
        and(
          eq(schema.websiteBuilderF66PrSyncRuns.tenantId, tenantId),
          eq(schema.websiteBuilderF66PrSyncRuns.syncId, syncId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF66PrSyncRuns.createdAt))
      .limit(limit)
      .all();
  }
}

export interface EscalationHandoffRow {
  id: string;
  tenantId: string;
  escalationId: string;
  targetSwarm: string;
  prdIncluded: number;
  astMapIncluded: number;
  latencyMs: number;
  bundleSha256: string;
  createdAt: number;
}

export class DrizzleEscalationHandoffRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    escalationId: string;
    targetSwarm: string;
    prdIncluded: boolean;
    astMapIncluded: boolean;
    latencyMs: number;
    bundleSha256: string;
    nowMs?: number;
  }): EscalationHandoffRow {
    const row: EscalationHandoffRow = {
      id: `esch_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      escalationId: params.escalationId,
      targetSwarm: params.targetSwarm,
      prdIncluded: params.prdIncluded ? 1 : 0,
      astMapIncluded: params.astMapIncluded ? 1 : 0,
      latencyMs: params.latencyMs,
      bundleSha256: params.bundleSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db
      .insert(schema.websiteBuilderF67EscalationHandoffs)
      .values(row)
      .run();
    return row;
  }

  listByEscalation(
    tenantId: string,
    escalationId: string,
    limit = 200,
  ): EscalationHandoffRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF67EscalationHandoffs)
      .where(
        and(
          eq(schema.websiteBuilderF67EscalationHandoffs.tenantId, tenantId),
          eq(
            schema.websiteBuilderF67EscalationHandoffs.escalationId,
            escalationId,
          ),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF67EscalationHandoffs.createdAt))
      .limit(limit)
      .all();
  }
}

export interface SovereignDeployRunRow {
  id: string;
  tenantId: string;
  deployerId: string;
  targetPlatform: string;
  preflightPassed: number;
  missingEnvCount: number;
  latencyMs: number;
  deploySha256: string;
  createdAt: number;
}

export class DrizzleSovereignDeployRunRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    deployerId: string;
    targetPlatform: string;
    preflightPassed: boolean;
    missingEnvCount: number;
    latencyMs: number;
    deploySha256: string;
    nowMs?: number;
  }): SovereignDeployRunRow {
    const row: SovereignDeployRunRow = {
      id: `sdep_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      deployerId: params.deployerId,
      targetPlatform: params.targetPlatform,
      preflightPassed: params.preflightPassed ? 1 : 0,
      missingEnvCount: params.missingEnvCount,
      latencyMs: params.latencyMs,
      deploySha256: params.deploySha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF68DeployRuns).values(row).run();
    return row;
  }

  listByDeployer(
    tenantId: string,
    deployerId: string,
    limit = 200,
  ): SovereignDeployRunRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF68DeployRuns)
      .where(
        and(
          eq(schema.websiteBuilderF68DeployRuns.tenantId, tenantId),
          eq(schema.websiteBuilderF68DeployRuns.deployerId, deployerId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF68DeployRuns.createdAt))
      .limit(limit)
      .all();
  }
}

export interface DomainVerificationRow {
  id: string;
  tenantId: string;
  domainId: string;
  hostname: string;
  dnsVerified: number;
  tlsVersion: string;
  edgeCacheEnabled: number;
  verifySha256: string;
  createdAt: number;
}

export class DrizzleDomainVerificationRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    domainId: string;
    hostname: string;
    dnsVerified: boolean;
    tlsVersion: string;
    edgeCacheEnabled: boolean;
    verifySha256: string;
    nowMs?: number;
  }): DomainVerificationRow {
    const row: DomainVerificationRow = {
      id: `dver_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      domainId: params.domainId,
      hostname: params.hostname,
      dnsVerified: params.dnsVerified ? 1 : 0,
      tlsVersion: params.tlsVersion,
      edgeCacheEnabled: params.edgeCacheEnabled ? 1 : 0,
      verifySha256: params.verifySha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db
      .insert(schema.websiteBuilderF69DomainVerifications)
      .values(row)
      .run();
    return row;
  }

  listByDomain(
    tenantId: string,
    domainId: string,
    limit = 200,
  ): DomainVerificationRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF69DomainVerifications)
      .where(
        and(
          eq(schema.websiteBuilderF69DomainVerifications.tenantId, tenantId),
          eq(schema.websiteBuilderF69DomainVerifications.domainId, domainId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF69DomainVerifications.createdAt))
      .limit(limit)
      .all();
  }
}

export interface DockerK8sExportBundleRow {
  id: string;
  tenantId: string;
  exportId: string;
  baseImage: string;
  helmIncluded: number;
  sbomIncluded: number;
  vendorPhoneHome: number;
  bundleSha256: string;
  createdAt: number;
}

export class DrizzleDockerK8sExportBundleRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    exportId: string;
    baseImage: string;
    helmIncluded: boolean;
    sbomIncluded: boolean;
    vendorPhoneHome: boolean;
    bundleSha256: string;
    nowMs?: number;
  }): DockerK8sExportBundleRow {
    const row: DockerK8sExportBundleRow = {
      id: `dkeb_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      exportId: params.exportId,
      baseImage: params.baseImage,
      helmIncluded: params.helmIncluded ? 1 : 0,
      sbomIncluded: params.sbomIncluded ? 1 : 0,
      vendorPhoneHome: params.vendorPhoneHome ? 1 : 0,
      bundleSha256: params.bundleSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF70ExportBundles).values(row).run();
    return row;
  }

  listByExport(
    tenantId: string,
    exportId: string,
    limit = 200,
  ): DockerK8sExportBundleRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF70ExportBundles)
      .where(
        and(
          eq(schema.websiteBuilderF70ExportBundles.tenantId, tenantId),
          eq(schema.websiteBuilderF70ExportBundles.exportId, exportId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF70ExportBundles.createdAt))
      .limit(limit)
      .all();
  }
}

// --- Batch 15 Immutable Ledger Repositories (R36-F71..R36-F75) ---

export interface TelemetryInjectionRow {
  id: string;
  tenantId: string;
  configId: string;
  sdkTarget: string;
  noopFallback: number;
  filesInstrumented: number;
  privacyBeaconsEnabled: number;
  injectionSha256: string;
  createdAt: number;
}

export class DrizzleTelemetryInjectionRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    configId: string;
    sdkTarget: string;
    noopFallback: boolean;
    filesInstrumented: number;
    privacyBeaconsEnabled: boolean;
    injectionSha256: string;
    nowMs?: number;
  }): TelemetryInjectionRow {
    const row: TelemetryInjectionRow = {
      id: `tinj_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      configId: params.configId,
      sdkTarget: params.sdkTarget,
      noopFallback: params.noopFallback ? 1 : 0,
      filesInstrumented: params.filesInstrumented,
      privacyBeaconsEnabled: params.privacyBeaconsEnabled ? 1 : 0,
      injectionSha256: params.injectionSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db
      .insert(schema.websiteBuilderF71TelemetryInjections)
      .values(row)
      .run();
    return row;
  }

  listByConfig(
    tenantId: string,
    configId: string,
    limit = 200,
  ): TelemetryInjectionRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF71TelemetryInjections)
      .where(
        and(
          eq(schema.websiteBuilderF71TelemetryInjections.tenantId, tenantId),
          eq(schema.websiteBuilderF71TelemetryInjections.configId, configId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF71TelemetryInjections.createdAt))
      .limit(limit)
      .all();
  }
}

export interface SastScanRow {
  id: string;
  tenantId: string;
  gateId: string;
  scanStage: string;
  criticalCount: number;
  highCount: number;
  waivedCount: number;
  blocked: number;
  scanSha256: string;
  createdAt: number;
}

export class DrizzleSastScanRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    gateId: string;
    scanStage: string;
    criticalCount: number;
    highCount: number;
    waivedCount: number;
    blocked: boolean;
    scanSha256: string;
    nowMs?: number;
  }): SastScanRow {
    const row: SastScanRow = {
      id: `sast_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      gateId: params.gateId,
      scanStage: params.scanStage,
      criticalCount: params.criticalCount,
      highCount: params.highCount,
      waivedCount: params.waivedCount,
      blocked: params.blocked ? 1 : 0,
      scanSha256: params.scanSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF72SastScans).values(row).run();
    return row;
  }

  listByGate(tenantId: string, gateId: string, limit = 200): SastScanRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF72SastScans)
      .where(
        and(
          eq(schema.websiteBuilderF72SastScans.tenantId, tenantId),
          eq(schema.websiteBuilderF72SastScans.gateId, gateId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF72SastScans.createdAt))
      .limit(limit)
      .all();
  }
}

export interface SbomReportRow {
  id: string;
  tenantId: string;
  auditorId: string;
  packageCount: number;
  criticalCves: number;
  bannedLicenses: number;
  hallucinatedPackages: number;
  passed: number;
  sbomSha256: string;
  createdAt: number;
}

export class DrizzleSbomReportRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    auditorId: string;
    packageCount: number;
    criticalCves: number;
    bannedLicenses: number;
    hallucinatedPackages: number;
    passed: boolean;
    sbomSha256: string;
    nowMs?: number;
  }): SbomReportRow {
    const row: SbomReportRow = {
      id: `sbom_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      auditorId: params.auditorId,
      packageCount: params.packageCount,
      criticalCves: params.criticalCves,
      bannedLicenses: params.bannedLicenses,
      hallucinatedPackages: params.hallucinatedPackages,
      passed: params.passed ? 1 : 0,
      sbomSha256: params.sbomSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF73SbomReports).values(row).run();
    return row;
  }

  listByAuditor(
    tenantId: string,
    auditorId: string,
    limit = 200,
  ): SbomReportRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF73SbomReports)
      .where(
        and(
          eq(schema.websiteBuilderF73SbomReports.tenantId, tenantId),
          eq(schema.websiteBuilderF73SbomReports.auditorId, auditorId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF73SbomReports.createdAt))
      .limit(limit)
      .all();
  }
}

export interface GovernanceCheckRow {
  id: string;
  tenantId: string;
  templateId: string;
  actorRole: string;
  lockedShellIntact: number;
  bypassAttempted: number;
  allowed: number;
  shellHashSha256: string;
  createdAt: number;
}

export class DrizzleGovernanceCheckRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    templateId: string;
    actorRole: string;
    lockedShellIntact: boolean;
    bypassAttempted: boolean;
    allowed: boolean;
    shellHashSha256: string;
    nowMs?: number;
  }): GovernanceCheckRow {
    const row: GovernanceCheckRow = {
      id: `govc_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      templateId: params.templateId,
      actorRole: params.actorRole,
      lockedShellIntact: params.lockedShellIntact ? 1 : 0,
      bypassAttempted: params.bypassAttempted ? 1 : 0,
      allowed: params.allowed ? 1 : 0,
      shellHashSha256: params.shellHashSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF74GovernanceChecks).values(row).run();
    return row;
  }

  listByTemplate(
    tenantId: string,
    templateId: string,
    limit = 200,
  ): GovernanceCheckRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF74GovernanceChecks)
      .where(
        and(
          eq(schema.websiteBuilderF74GovernanceChecks.tenantId, tenantId),
          eq(schema.websiteBuilderF74GovernanceChecks.templateId, templateId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF74GovernanceChecks.createdAt))
      .limit(limit)
      .all();
  }
}

export interface McpInvocationRow {
  id: string;
  tenantId: string;
  serverId: string;
  toolName: string;
  agentId: string;
  activeSandboxes: number;
  latencyMs: number;
  succeeded: number;
  resultSha256: string;
  createdAt: number;
}

export class DrizzleMcpInvocationRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    serverId: string;
    toolName: string;
    agentId: string;
    activeSandboxes: number;
    latencyMs: number;
    succeeded: boolean;
    resultSha256: string;
    nowMs?: number;
  }): McpInvocationRow {
    const row: McpInvocationRow = {
      id: `mcpi_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      serverId: params.serverId,
      toolName: params.toolName,
      agentId: params.agentId,
      activeSandboxes: params.activeSandboxes,
      latencyMs: params.latencyMs,
      succeeded: params.succeeded ? 1 : 0,
      resultSha256: params.resultSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF75McpInvocations).values(row).run();
    return row;
  }

  listByServer(
    tenantId: string,
    serverId: string,
    limit = 200,
  ): McpInvocationRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF75McpInvocations)
      .where(
        and(
          eq(schema.websiteBuilderF75McpInvocations.tenantId, tenantId),
          eq(schema.websiteBuilderF75McpInvocations.serverId, serverId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF75McpInvocations.createdAt))
      .limit(limit)
      .all();
  }
}

// Batch 16 (R36-F76..R36-F80) Ledger Repositories

export interface CloneRunRow {
  id: string;
  tenantId: string;
  configId: string;
  sourceKind: string;
  ssimScore: number;
  flexGridNormalized: number;
  astNodesEmitted: number;
  outputSha256: string;
  createdAt: number;
}

export class DrizzleCloneRunRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    configId: string;
    sourceKind: string;
    ssimScore: number;
    flexGridNormalized: boolean;
    astNodesEmitted: number;
    outputSha256: string;
    nowMs?: number;
  }): CloneRunRow {
    const row: CloneRunRow = {
      id: `clnr_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      configId: params.configId,
      sourceKind: params.sourceKind,
      ssimScore: params.ssimScore,
      flexGridNormalized: params.flexGridNormalized ? 1 : 0,
      astNodesEmitted: params.astNodesEmitted,
      outputSha256: params.outputSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF76CloneRuns).values(row).run();
    return row;
  }

  listByConfig(tenantId: string, configId: string, limit = 200): CloneRunRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF76CloneRuns)
      .where(
        and(
          eq(schema.websiteBuilderF76CloneRuns.tenantId, tenantId),
          eq(schema.websiteBuilderF76CloneRuns.configId, configId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF76CloneRuns.createdAt))
      .limit(limit)
      .all();
  }
}

export interface ExpoExportRow {
  id: string;
  tenantId: string;
  configId: string;
  expoSdkVersion: string;
  screensExported: number;
  blockedNativeModules: number;
  qrPreviewLatencyMs: number;
  bundleSha256: string;
  createdAt: number;
}

export class DrizzleExpoExportRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    configId: string;
    expoSdkVersion: string;
    screensExported: number;
    blockedNativeModules: number;
    qrPreviewLatencyMs: number;
    bundleSha256: string;
    nowMs?: number;
  }): ExpoExportRow {
    const row: ExpoExportRow = {
      id: `expx_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      configId: params.configId,
      expoSdkVersion: params.expoSdkVersion,
      screensExported: params.screensExported,
      blockedNativeModules: params.blockedNativeModules,
      qrPreviewLatencyMs: params.qrPreviewLatencyMs,
      bundleSha256: params.bundleSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF77ExpoExports).values(row).run();
    return row;
  }

  listByConfig(
    tenantId: string,
    configId: string,
    limit = 200,
  ): ExpoExportRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF77ExpoExports)
      .where(
        and(
          eq(schema.websiteBuilderF77ExpoExports.tenantId, tenantId),
          eq(schema.websiteBuilderF77ExpoExports.configId, configId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF77ExpoExports.createdAt))
      .limit(limit)
      .all();
  }
}

export interface MemoryEntryRow {
  id: string;
  tenantId: string;
  memoryId: string;
  patternKey: string;
  buildPassDeltaPct: number;
  deprecated: number;
  quarterTag: string;
  entrySha256: string;
  createdAt: number;
}

export class DrizzleMemoryEntryRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    memoryId: string;
    patternKey: string;
    buildPassDeltaPct: number;
    deprecated: boolean;
    quarterTag: string;
    entrySha256: string;
    nowMs?: number;
  }): MemoryEntryRow {
    const row: MemoryEntryRow = {
      id: `meme_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      memoryId: params.memoryId,
      patternKey: params.patternKey,
      buildPassDeltaPct: params.buildPassDeltaPct,
      deprecated: params.deprecated ? 1 : 0,
      quarterTag: params.quarterTag,
      entrySha256: params.entrySha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF78MemoryEntries).values(row).run();
    return row;
  }

  listByMemory(
    tenantId: string,
    memoryId: string,
    limit = 200,
  ): MemoryEntryRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF78MemoryEntries)
      .where(
        and(
          eq(schema.websiteBuilderF78MemoryEntries.tenantId, tenantId),
          eq(schema.websiteBuilderF78MemoryEntries.memoryId, memoryId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF78MemoryEntries.createdAt))
      .limit(limit)
      .all();
  }
}

export interface ModelLicenseAuditRow {
  id: string;
  tenantId: string;
  registryId: string;
  modelId: string;
  weightLicense: string;
  verdict: string;
  quarantined: number;
  estimatedBuildUsd: number;
  auditSha256: string;
  createdAt: number;
}

export class DrizzleModelLicenseAuditRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    registryId: string;
    modelId: string;
    weightLicense: string;
    verdict: string;
    quarantined: boolean;
    estimatedBuildUsd: number;
    auditSha256: string;
    nowMs?: number;
  }): ModelLicenseAuditRow {
    const row: ModelLicenseAuditRow = {
      id: `mlaud_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      registryId: params.registryId,
      modelId: params.modelId,
      weightLicense: params.weightLicense,
      verdict: params.verdict,
      quarantined: params.quarantined ? 1 : 0,
      estimatedBuildUsd: params.estimatedBuildUsd,
      auditSha256: params.auditSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF79LicenseAudits).values(row).run();
    return row;
  }

  listByRegistry(
    tenantId: string,
    registryId: string,
    limit = 200,
  ): ModelLicenseAuditRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF79LicenseAudits)
      .where(
        and(
          eq(schema.websiteBuilderF79LicenseAudits.tenantId, tenantId),
          eq(schema.websiteBuilderF79LicenseAudits.registryId, registryId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF79LicenseAudits.createdAt))
      .limit(limit)
      .all();
  }
}

export interface AutonomousExecRunRow {
  id: string;
  tenantId: string;
  pipelineId: string;
  mcpTool: string;
  hitlApproved: number;
  greenBuild: number;
  estimatedLlmUsd: number;
  rollbackRef: string;
  runSha256: string;
  createdAt: number;
}

export class DrizzleAutonomousExecRunRepository {
  constructor(private readonly db: ProdDb) {}

  record(params: {
    tenantId: string;
    pipelineId: string;
    mcpTool: string;
    hitlApproved: boolean;
    greenBuild: boolean;
    estimatedLlmUsd: number;
    rollbackRef: string;
    runSha256: string;
    nowMs?: number;
  }): AutonomousExecRunRow {
    const row: AutonomousExecRunRow = {
      id: `aexec_${crypto.randomUUID()}`,
      tenantId: params.tenantId,
      pipelineId: params.pipelineId,
      mcpTool: params.mcpTool,
      hitlApproved: params.hitlApproved ? 1 : 0,
      greenBuild: params.greenBuild ? 1 : 0,
      estimatedLlmUsd: params.estimatedLlmUsd,
      rollbackRef: params.rollbackRef,
      runSha256: params.runSha256,
      createdAt: params.nowMs ?? Date.now(),
    };
    this.db.insert(schema.websiteBuilderF80ExecutionRuns).values(row).run();
    return row;
  }

  listByPipeline(
    tenantId: string,
    pipelineId: string,
    limit = 200,
  ): AutonomousExecRunRow[] {
    return this.db
      .select()
      .from(schema.websiteBuilderF80ExecutionRuns)
      .where(
        and(
          eq(schema.websiteBuilderF80ExecutionRuns.tenantId, tenantId),
          eq(schema.websiteBuilderF80ExecutionRuns.pipelineId, pipelineId),
        ),
      )
      .orderBy(desc(schema.websiteBuilderF80ExecutionRuns.createdAt))
      .limit(limit)
      .all();
  }
}
