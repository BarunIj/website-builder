import { createHash } from "node:crypto";

export interface SqlAnalysisResult {
  destructiveFindings: string[];
  isDestructive: boolean;
  statementCount: number;
  sqlSha256: string;
}

export interface PreMigrateDumpResult {
  dumpSql: string;
  backupDumpSha256: string;
  byteLength: number;
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

export function analyzeMigrationSql(proposedSql: string): SqlAnalysisResult {
  const sqlSha256 = sha256Hex(proposedSql);
  const cleaned = stripSqlComments(proposedSql);
  const statements = cleaned
    .split(";")
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0);

  const destructiveFindings: string[] = [];

  for (const statement of statements) {
    if (/\bDROP\s+TABLE\b/i.test(statement)) {
      destructiveFindings.push("DROP TABLE detected");
    }
    if (/\bDROP\s+COLUMN\b/i.test(statement)) {
      destructiveFindings.push("DROP COLUMN detected");
    }
    if (/\bTRUNCATE\b/i.test(statement)) {
      destructiveFindings.push("TRUNCATE detected");
    }
    if (/\bDELETE\s+FROM\b/i.test(statement) && !/\bWHERE\b/i.test(statement)) {
      destructiveFindings.push("DELETE FROM without WHERE detected");
    }
  }

  return {
    destructiveFindings,
    isDestructive: destructiveFindings.length > 0,
    statementCount: statements.length,
    sqlSha256,
  };
}

export function createPreMigrateDump(
  currentSchemaSnapshot: string,
  designerId: string,
): PreMigrateDumpResult {
  const normalizedSnapshot = currentSchemaSnapshot.replace(/\r\n/g, "\n");
  const dumpSql = [
    "-- PGlite Pre-Migrate Backup Dump",
    `-- designer_id: ${designerId}`,
    "BEGIN;",
    normalizedSnapshot.length > 0
      ? normalizedSnapshot
      : "-- (empty schema snapshot)",
    "COMMIT;",
    "",
  ].join("\n");

  const backupDumpSha256 = sha256Hex(dumpSql);

  return {
    dumpSql,
    backupDumpSha256,
    byteLength: Buffer.byteLength(dumpSql, "utf8"),
  };
}
