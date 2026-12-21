import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTableName } from "drizzle-orm";
import { expect, it } from "vitest";
import * as schema from "../../src/db/prod_schema";
import { createProdSqliteDb } from "../../src/server/prod/db_repositories";

it("upgrades through all production batches and reopens without losing the F15 row", () => {
  const sqlite = new Database(":memory:");
  const runtime = createProdSqliteDb();
  const old = mkdtempSync(join(tmpdir(), "wb-upgrade-"));
  try {
    const db = drizzle(sqlite);
    const options = { migrationsFolder: "drizzle" };
    const journal = JSON.parse(
      readFileSync("drizzle/meta/_journal.json", "utf8"),
    );
    expect(journal.entries.length).toBeGreaterThanOrEqual(74);
    journal.entries = journal.entries.slice(0, 58);
    mkdirSync(join(old, "meta"));
    writeFileSync(join(old, "meta/_journal.json"), JSON.stringify(journal));
    for (const { tag } of journal.entries)
      copyFileSync(join("drizzle", tag + ".sql"), join(old, tag + ".sql"));
    migrate(db, { migrationsFolder: old });
    migrate(db, options);
    const names = (client: Database.Database) =>
      client
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'website_builder_%' OR name LIKE 'prod_%') ORDER BY name",
        )
        .pluck()
        .all();
    expect(names(sqlite)).toEqual(names(runtime.$client));
    const table = getTableName(schema.websiteBuilderCiQualitySnapshotsF15);
    sqlite
      .prepare(
        "INSERT INTO " +
          table +
          " (id,tenant_id,idempotency_key,status,payload_json,audit_checksum,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run("retained", "tenant", "idem", "failed", "{}", "hash", 1, 1);
    migrate(db, options);
    expect(
      sqlite
        .prepare("SELECT id FROM " + table)
        .pluck()
        .get(),
    ).toBe("retained");
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  } finally {
    rmSync(old, { recursive: true, force: true });
    sqlite.close();
    runtime.$client.close();
  }
});
