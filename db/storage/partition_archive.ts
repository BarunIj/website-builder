import { createHash } from "node:crypto";
import { Client } from "pg";
import { z } from "zod";
import { formatTimeBucket } from "./postgres_object_store_partitioning_backup_adapter";
import { PartitionCatalogCreateSchema } from "./postgres_object_store_partitioning_backup_schema";

// Connection strings, credentials, target names and row estimates are never caller input.
export const catalog = PartitionCatalogCreateSchema.pick({
  tableName: true,
  rangeGranularity: true,
  shardCount: true,
  retentionDays: true,
  timestampIso: true,
})
  .extend({
    tableName: z.string().regex(/^[a-z][a-z0-9_]{1,62}$/),
    timestampIso: z.iso.datetime().refine((t) => /^([1-8]\d{3})-/.test(t)),
  })
  .strict();
type Plan = z.output<typeof catalog>;
export interface ArchiveConfig {
  source?: string;
  destination?: string;
  table?: string;
  objects?: string;
  token?: string;
}
export const archiveConfig = (): ArchiveConfig => ({
  source: process.env.F17_SOURCE_DATABASE_URL,
  destination: process.env.F17_RESTORE_DATABASE_URL,
  table: process.env.F17_SOURCE_TABLE,
  objects: process.env.F17_OBJECT_PREFIX,
  token: process.env.F17_OBJECT_TOKEN,
});
const MAX_ROWS = 5000,
  MAX_BYTES = 8 * 1024 * 1024;
const sha = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
const identity = (tenant: string, id: string) =>
  sha(JSON.stringify([tenant, id]));
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const receiptSchema = z
  .object({
    sha256: digest,
    rowCount: z.number().int().positive().max(MAX_ROWS),
    sizeBytes: z.number().int().positive().max(MAX_BYTES),
    expiresAt: z.number().int().positive(),
    objectKey: z.string().regex(/^[0-9a-f]{64}\/[0-9a-f]{64}\.json$/),
  })
  .strict();
type Receipt = z.infer<typeof receiptSchema>;
export function configured(c: ArchiveConfig, plan: Plan) {
  if (
    !c.source ||
    !c.destination ||
    !c.objects ||
    !c.token?.trim() ||
    plan.tableName !== c.table
  )
    return false;
  const valid = (url: string, kind: "pg" | "object") => {
    if (!URL.canParse(url)) return false;
    const u = new URL(url);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    if (kind === "object")
      return (
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        (u.protocol === "https:" || (local && u.protocol === "http:"))
      );
    return (
      ["postgres:", "postgresql:"].includes(u.protocol) &&
      (local || u.searchParams.get("sslmode") === "verify-full")
    );
  };
  return (
    valid(c.source, "pg") &&
    valid(c.destination, "pg") &&
    valid(c.objects, "object")
  );
}
async function transaction<T>(
  connectionString: string,
  readOnly: boolean,
  fn: (db: Client) => Promise<T>,
) {
  const db = new Client({
    connectionString,
    connectionTimeoutMillis: 4000,
    statement_timeout: 8000,
    query_timeout: 10000,
  });
  try {
    await db.connect();
    await db.query(
      readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN",
    );
    await db.query("SET LOCAL TIME ZONE 'UTC'");
    await db.query("SET LOCAL search_path TO pg_catalog");
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } finally {
    // Closing an uncommitted connection also rolls back failed DDL and row inserts.
    await db.end();
  }
}

function serialize(tenant: string, id: string, plan: Plan, rows: string[]) {
  return Buffer.from(
    JSON.stringify({ format: 1, tenant, id, plan: catalog.parse(plan), rows }),
  );
}
function keyFor(tenant: string, id: string, hash: string) {
  return identity(tenant, id) + "/" + hash + ".json";
}
async function object(
  c: ArchiveConfig,
  key: string,
  signal: AbortSignal,
  bytes?: Buffer,
) {
  const url = c.objects!.replace(/\/+$/, "") + "/" + key;
  const response = await fetch(url, {
    method: bytes ? "PUT" : "GET",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    headers: {
      authorization: "Bearer " + c.token,
      ...(bytes
        ? { "content-type": "application/json", "if-none-match": "*" }
        : {}),
    },
    body: bytes ? new Uint8Array(bytes) : undefined,
  });
  if (bytes) {
    await response.body?.cancel();
    if (![200, 201, 204, 412].includes(response.status))
      throw Error("Object write failed");
    return Buffer.alloc(0);
  }
  if (response.status !== 200 || !response.body)
    throw Error("Object read failed");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    total += part.value.length;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw Error("Object too large");
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}
export async function snapshot(
  c: ArchiveConfig,
  tenant: string,
  id: string,
  input: Plan,
  signal: AbortSignal,
): Promise<Receipt> {
  const plan = catalog.parse(input);
  if (!configured(c, plan)) throw Error("Unavailable");
  const bucket = formatTimeBucket(plan.timestampIso, plan.rangeGranularity);
  const rows = await transaction(c.source!, true, async (db) => {
    // The identifier must pass the identifier grammar and equal the operator's allowlist.
    const table = 'public."' + plan.tableName + '"';
    const predicate =
      "tenant_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz";
    const values = [tenant, bucket.rangeStart, bucket.rangeEnd];
    const {
      rows: [stats],
    } = await db.query(
      "SELECT count(*)::int AS count, sum(octet_length(doc))::bigint AS bytes FROM (SELECT to_jsonb(t)::text AS doc FROM " +
        table +
        " t WHERE " +
        predicate +
        " LIMIT 5001) bounded",
      values,
    );
    if (
      !stats.count ||
      stats.count > MAX_ROWS ||
      Number(stats.bytes) > MAX_BYTES
    )
      throw Error("Empty or oversized partition");
    const result = await db.query<{ doc: string }>(
      "SELECT to_jsonb(t)::text AS doc FROM " +
        table +
        " t WHERE " +
        predicate +
        ' ORDER BY (to_jsonb(t)::text) COLLATE "C"',
      values,
    );
    return result.rows.map((row) => row.doc);
  });
  const bytes = serialize(tenant, id, plan, rows);
  if (bytes.length > MAX_BYTES) throw Error("Encoded object too large");
  const hash = sha(bytes),
    key = keyFor(tenant, id, hash);
  await object(c, key, signal, bytes);
  const stored = await object(c, key, signal);
  if (!bytes.equals(stored)) throw Error("Read-back mismatch");
  return receiptSchema.parse({
    sha256: hash,
    rowCount: rows.length,
    sizeBytes: bytes.length,
    objectKey: key,
    expiresAt: Date.now() + plan.retentionDays * 86400000,
  });
}

export async function restore(
  c: ArchiveConfig,
  tenant: string,
  id: string,
  input: Plan,
  stored: Receipt,
  signal: AbortSignal,
) {
  const plan = catalog.parse(input),
    receipt = receiptSchema.parse(stored);
  if (
    !configured(c, plan) ||
    receipt.expiresAt <= Date.now() ||
    receipt.objectKey !== keyFor(tenant, id, receipt.sha256)
  )
    throw Error("Archive unavailable");
  const bytes = await object(c, receipt.objectKey, signal);
  if (bytes.length !== receipt.sizeBytes || sha(bytes) !== receipt.sha256)
    throw Error("Corrupt archive");
  const rows = z
    .array(z.string())
    .length(receipt.rowCount)
    .parse(JSON.parse(bytes.toString("utf8")).rows);
  if (!serialize(tenant, id, plan, rows).equals(bytes))
    throw Error("Archive belongs to another catalog");
  const { rangeStart, rangeEnd } = formatTimeBucket(
    plan.timestampIso,
    plan.rangeGranularity,
  );
  // Never replace a source table. Each recovery has its own immutable namespace.
  const name = "recovery_" + identity(tenant, id).slice(0, 32);
  const root = "f17_restore." + name,
    range = root + "_range";
  return transaction(c.destination!, false, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      root,
    ]);
    await db.query("CREATE SCHEMA IF NOT EXISTS f17_restore");
    const exists = await db.query(
      "SELECT to_regclass($1) IS NOT NULL AS present",
      [root],
    );
    if (!exists.rows[0].present) {
      await db.query(
        "CREATE TABLE " +
          root +
          " (ordinal integer NOT NULL,tenant_id text NOT NULL,created_at timestamptz NOT NULL,document jsonb NOT NULL, PRIMARY KEY(tenant_id,created_at,ordinal)) PARTITION BY RANGE(created_at)",
      );
      await db.query(
        "CREATE TABLE " +
          range +
          " PARTITION OF " +
          root +
          " FOR VALUES FROM ('" +
          rangeStart +
          "') TO ('" +
          rangeEnd +
          "') PARTITION BY HASH(tenant_id)",
      );
    }
    // Native partition hashing differs from the old client-side routing estimate.
    const result = await db.query(
      "SELECT i FROM generate_series(0,$2::int-1) AS i WHERE satisfies_hash_partition($1::regclass,$2::int,i,$3::text)",
      [range, plan.shardCount, tenant],
    );
    if (result.rowCount !== 1) throw Error("Invalid recovery shard");
    const shardIndex = z.number().int().nonnegative().parse(result.rows[0].i);
    const leaf = root + "_h" + shardIndex;
    if (!exists.rows[0].present) {
      await db.query(
        "CREATE TABLE " +
          leaf +
          " PARTITION OF " +
          range +
          " FOR VALUES WITH (MODULUS " +
          plan.shardCount +
          ", REMAINDER " +
          shardIndex +
          ")",
      );
      await db.query(
        "INSERT INTO " +
          root +
          " (ordinal,tenant_id,created_at,document) SELECT n,doc->>'tenant_id',(doc->>'created_at')::timestamptz,doc FROM unnest($1::jsonb[]) WITH ORDINALITY AS input(doc,n)",
        [rows],
      );
    }
    const check = await db.query<{ doc: string; valid: boolean }>(
      "SELECT document::text AS doc, (tenant_id=$1 AND created_at=(document->>'created_at')::timestamptz AND tableoid=$2::regclass) AS valid FROM " +
        root +
        " ORDER BY ordinal LIMIT 5001",
      [tenant, leaf],
    );
    if (
      check.rows.length !== rows.length ||
      check.rows.some((item, i) => !item.valid || item.doc !== rows[i])
    )
      throw Error("Restore verification failed");
    signal.throwIfAborted();
    return {
      partitionName: leaf,
      shardIndex,
      table: root,
      rowCount: rows.length,
      sha256: receipt.sha256,
    };
  });
}
