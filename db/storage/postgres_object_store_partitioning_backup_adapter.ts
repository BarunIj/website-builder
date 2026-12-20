import crypto from "node:crypto";
import type { RangeGranularity } from "./postgres_object_store_partitioning_backup_schema";

export const F17_CONTRACT = "internal.core.v1" as const;

export interface TimeBucket {
  bucketKey: string;
  rangeStart: string;
  rangeEnd: string;
  bucketRange: string;
}

export interface BackupManifest {
  tenantId: string;
  tableName: string;
  partitionName: string;
  shardIndex: number;
  bucketRange: string;
  storageUri: string;
  rowCount: number;
  sizeBytes: number;
  createdAtIso: string;
}

export function computeTenantShard(
  tenantKey: string,
  shardCount: number,
): number {
  if (!tenantKey) {
    throw new Error("tenantKey must be a non-empty string");
  }
  if (!Number.isInteger(shardCount) || shardCount < 2 || shardCount > 256) {
    throw new Error("shardCount must be an integer between 2 and 256");
  }
  const digest = crypto.createHash("sha256").update(tenantKey, "utf8").digest();
  const hashInt = digest.readUInt32BE(0);
  return hashInt % shardCount;
}

function formatUtcDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatTimeBucket(
  timestampIso: string,
  granularity: RangeGranularity,
): TimeBucket {
  const parsed = new Date(timestampIso);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestampIso: ${timestampIso}`);
  }

  const year = parsed.getUTCFullYear();
  const month = parsed.getUTCMonth();
  const day = parsed.getUTCDate();

  if (granularity === "daily") {
    const start = new Date(Date.UTC(year, month, day));
    const end = new Date(Date.UTC(year, month, day + 1));
    const rangeStart = formatUtcDate(start);
    const rangeEnd = formatUtcDate(end);
    return {
      bucketKey: rangeStart.replaceAll("-", "_"),
      rangeStart,
      rangeEnd,
      bucketRange: `${rangeStart}..${rangeEnd}`,
    };
  }

  if (granularity === "weekly") {
    const dow = parsed.getUTCDay();
    const diffToMonday = dow === 0 ? -6 : 1 - dow;
    const start = new Date(Date.UTC(year, month, day + diffToMonday));
    const end = new Date(
      Date.UTC(
        start.getUTCFullYear(),
        start.getUTCMonth(),
        start.getUTCDate() + 7,
      ),
    );
    const rangeStart = formatUtcDate(start);
    const rangeEnd = formatUtcDate(end);
    return {
      bucketKey: `w_${rangeStart.replaceAll("-", "_")}`,
      rangeStart,
      rangeEnd,
      bucketRange: `${rangeStart}..${rangeEnd}`,
    };
  }

  const start = new Date(Date.UTC(year, month, 1));
  const end = new Date(Date.UTC(year, month + 1, 1));
  const rangeStart = formatUtcDate(start);
  const rangeEnd = formatUtcDate(end);
  const monthKey = `${year}_${String(month + 1).padStart(2, "0")}`;
  return {
    bucketKey: monthKey,
    rangeStart,
    rangeEnd,
    bucketRange: `${rangeStart}..${rangeEnd}`,
  };
}

export function buildPartitionName(
  tableName: string,
  shardIndex: number,
  bucketKey: string,
): string {
  const paddedShard = String(shardIndex).padStart(3, "0");
  return `${tableName}_p_${bucketKey}_s${paddedShard}`;
}

export function generatePartitionDdl(params: {
  tableName: string;
  partitionName: string;
  shardIndex: number;
  shardCount: number;
  rangeStart: string;
  rangeEnd: string;
  granularity: RangeGranularity;
}): string {
  const rangePartition = `${params.tableName}_r_${params.rangeStart.replaceAll("-", "_")}`;
  return [
    `-- Partition DDL (${F17_CONTRACT}, granularity=${params.granularity})`,
    `CREATE TABLE IF NOT EXISTS ${rangePartition} PARTITION OF ${params.tableName}`,
    `  FOR VALUES FROM ('${params.rangeStart}') TO ('${params.rangeEnd}')`,
    `  PARTITION BY HASH (tenant_id);`,
    `CREATE TABLE IF NOT EXISTS ${params.partitionName} PARTITION OF ${rangePartition}`,
    `  FOR VALUES WITH (MODULUS ${params.shardCount}, REMAINDER ${params.shardIndex});`,
    `CREATE INDEX IF NOT EXISTS idx_${params.partitionName}_tenant_ts`,
    `  ON ${params.partitionName} (tenant_id, created_at DESC);`,
  ].join("\n");
}

function canonicalizeManifest(manifest: BackupManifest): string {
  return JSON.stringify({
    bucketRange: manifest.bucketRange,
    createdAtIso: manifest.createdAtIso,
    partitionName: manifest.partitionName,
    rowCount: manifest.rowCount,
    shardIndex: manifest.shardIndex,
    sizeBytes: manifest.sizeBytes,
    storageUri: manifest.storageUri,
    tableName: manifest.tableName,
    tenantId: manifest.tenantId,
  });
}

export function buildBackupManifest(params: {
  tenantId: string;
  tableName: string;
  partitionName: string;
  shardIndex: number;
  bucketRange: string;
  storageUri: string;
  rowCount: number;
  sizeBytes: number;
  createdAtIso?: string;
}): { manifest: BackupManifest; manifestSha256: string } {
  const manifest: BackupManifest = {
    tenantId: params.tenantId,
    tableName: params.tableName,
    partitionName: params.partitionName,
    shardIndex: params.shardIndex,
    bucketRange: params.bucketRange,
    storageUri: params.storageUri,
    rowCount: params.rowCount,
    sizeBytes: params.sizeBytes,
    createdAtIso: params.createdAtIso ?? new Date().toISOString(),
  };
  const manifestSha256 = crypto
    .createHash("sha256")
    .update(canonicalizeManifest(manifest), "utf8")
    .digest("hex");
  return { manifest, manifestSha256 };
}

export function verifyBackupManifest(
  manifest: BackupManifest,
  expectedSha256: string,
): boolean {
  const actualSha256 = crypto
    .createHash("sha256")
    .update(canonicalizeManifest(manifest), "utf8")
    .digest("hex");
  const actualBuf = Buffer.from(actualSha256, "hex");
  const expectedBuf = Buffer.from(expectedSha256, "hex");
  if (actualBuf.length !== expectedBuf.length || expectedBuf.length === 0) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}
