import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { expect, it } from "vitest";
import { createF17Module } from "../../src/server/prod/routes/f17_route";
import { DrizzleBackupSnapshotRepository } from "../../src/server/prod/db_repositories";
import { contract, openFixture } from "./http";
import {
  catalog,
  configured,
  restore,
} from "../../db/storage/partition_archive";

const input = {
  tableName: "events_log",
  timestampIso: "2026-12-19T12:00:00.000Z",
  shardCount: 8,
  retentionDays: 7,
};
contract(createF17Module, input, { ...input, retentionDays: 90 });

it("never treats a plan or a supplied count as a backup, and fails closed without a provider", async () => {
  const f = await openFixture((db) => createF17Module(db, {}), ":memory:");
  try {
    for (const bad of [
      { rowCountEstimate: 123 },
      { objectStoreBucket: "https://example.org" },
      { tableName: "a.b" },
      { timestampIso: "not-a-date" },
      { simulateDegraded: true },
    ]) {
      expect((await f.call("POST", "", { ...input, ...bad })).status).toBe(400);
    }
    expect(f.usage()).toHaveLength(0);
    const { record } = await (await f.call("POST", "", input)).json();
    expect(record.status).toBe("planned");
    const path = "/" + record.id;
    expect(
      (await f.call("POST", path + "/backup", { expectedVersion: 1 })).status,
    ).toBe(503);
    expect(
      (await f.call("POST", path + "/restore", { expectedVersion: 1 })).status,
    ).toBe(409);
    expect(
      (await f.call("POST", path + "/backup?arg=x", { expectedVersion: 1 }))
        .status,
    ).toBe(400);
    expect(
      (
        await f.call("POST", path + "/backup", {
          expectedVersion: 1,
          tenant: "other",
        })
      ).status,
    ).toBe(400);
    expect(await (await f.call("GET", path + "/events")).text()).toContain(
      "partitioning_backup.v1",
    );
    expect(
      new DrizzleBackupSnapshotRepository(f.db).listByTenant("one"),
    ).toEqual([]);
    const plan = catalog.parse(input);
    expect(
      configured(
        {
          source: "postgres://db/source",
          destination: "postgres://db/dest",
          objects: "https://bucket.example",
          token: "test",
          table: input.tableName,
        },
        plan,
      ),
    ).toBe(false);
  } finally {
    f.close();
  }
});

it("backs up only the caller's time range and verifies an independent partitioned PostgreSQL recovery after restart", async () => {
  const raw = process.env.WIRING_TEST_URL;
  if (!raw || !["127.0.0.1", "localhost"].includes(new URL(raw).hostname))
    throw Error("Use a disposable loopback WIRING_TEST_URL");
  const suffix = randomUUID().replaceAll("-", "");
  const tableName = "events_" + suffix,
    destination = "restore_" + suffix;
  const dest = new URL(raw);
  dest.pathname = "/" + destination;
  const source = new Client({ connectionString: raw });
  const target = new Client({ connectionString: dest.href });
  const dir = mkdtempSync(join(tmpdir(), "f17-"));
  const path = join(dir, "catalog.sqlite");
  let mode = "interrupt",
    written: Buffer | undefined,
    storedPath: string | undefined;
  let hits = 0;
  const server = createServer(async (req, res) => {
    hits++;
    if (
      req.headers.authorization !== "Bearer fixture" ||
      !req.url?.match(/^\/bucket\/[0-9a-f]{64}\/[0-9a-f]{64}\.json$/)
    ) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      for await (const part of req) chunks.push(Buffer.from(part));
      if (req.headers["if-none-match"] !== "*") {
        res.writeHead(400).end();
        return;
      }
      if (mode === "interrupt") {
        res.writeHead(503).end();
        return;
      }
      if (written) {
        res.writeHead(412).end();
        return;
      }
      written = Buffer.concat(chunks);
      storedPath = req.url;
      res.writeHead(201).end();
      return;
    }
    if (req.url !== storedPath) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200).end(mode === "corrupt" ? "bad" : written);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("Missing test socket");
  const config = {
    source: raw,
    destination: dest.href,
    table: tableName,
    objects: "http://127.0.0.1:" + addr.port + "/bucket",
    token: "fixture",
  };
  const open = () => openFixture((db) => createF17Module(db, config), path);
  let f = await open();
  try {
    await source.connect();
    await source.query("CREATE DATABASE " + destination);
    await target.connect();
    await source.query(
      "CREATE TABLE public." +
        tableName +
        " (tenant_id text NOT NULL,created_at timestamptz NOT NULL, amount numeric NOT NULL)",
    );
    await source.query(
      "INSERT INTO public." +
        tableName +
        " VALUES ('one','2026-12-01T00:00:00Z',9007199254740993.123456),('one','2026-12-31T23:59:59.999999Z',7),('two','2026-12-02T00:00:00Z',99),('one','2027-01-01T00:00:00Z',77)",
    );
    const plan = catalog.parse({ ...input, tableName });
    const { record } = await (await f.call("POST", "", plan)).json();
    const prefix = "/" + record.id;
    const backup = (key = f.owner) =>
      f.call("POST", prefix + "/backup", { expectedVersion: 1 }, key);
    expect((await backup(f.peer)).status).toBe(409);
    expect((await backup(f.viewer)).status).toBe(403);
    expect(hits).toBe(0);
    expect((await backup()).status).toBe(502);
    mode = "corrupt";
    expect((await backup()).status).toBe(502);
    expect(f.usage()).toHaveLength(1);
    expect(
      new DrizzleBackupSnapshotRepository(f.db).listByTenant("one"),
    ).toHaveLength(0);
    mode = "ok";
    const results = await Promise.all([backup(), backup()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const { receipt } = await results.find((r) => r.status === 200)!.json();
    expect(receipt.rowCount).toBe(2);
    expect(receipt.sizeBytes).toBe(written?.length);
    expect(written?.toString()).toContain("9007199254740993.123456");
    expect(
      new DrizzleBackupSnapshotRepository(f.db).listByTenant("one"),
    ).toMatchObject([
      { manifestSha256: receipt.sha256, rowCount: 2, status: "verified" },
    ]);
    expect(
      (
        await f.call("PATCH", prefix, {
          expectedVersion: 2,
          retentionDays: 365,
        })
      ).status,
    ).toBe(409);
    await expect(
      restore(
        config,
        "one",
        record.id,
        plan,
        { ...receipt, expiresAt: 1 },
        new AbortController().signal,
      ),
    ).rejects.toThrow("unavailable");
    await expect(
      restore(
        config,
        "two",
        record.id,
        plan,
        receipt,
        new AbortController().signal,
      ),
    ).rejects.toThrow("unavailable");
    await source.query("DROP TABLE public." + tableName);
    f.close();
    f = await open();
    const recover = () =>
      f.call("POST", prefix + "/restore", { expectedVersion: 2 });
    mode = "corrupt";
    expect((await recover()).status).toBe(502);
    expect((await (await f.call("GET", prefix)).json()).record.status).toBe(
      "verified",
    );
    mode = "ok";
    f.db.$client.exec(
      "CREATE TRIGGER deny_restore BEFORE INSERT ON prod_usage_ledger BEGIN SELECT RAISE(ABORT,'ledger failure'); END",
    );
    expect((await recover()).status).toBe(502);
    expect(f.usage()).toHaveLength(2);
    f.db.$client.exec("DROP TRIGGER deny_restore");
    const response = await recover();
    const output = await response.json();
    expect(response.status, JSON.stringify(output)).toBe(200);
    expect(output).toMatchObject({
      status: "restored",
      version: 3,
      recovery: { rowCount: 2, sha256: receipt.sha256 },
    });
    expect(output.recovery.table).toMatch(
      /^f17_restore\.recovery_[a-f0-9]{32}$/,
    );
    const rows = await target.query(
      "SELECT tenant_id, document->>'amount' AS amount, tableoid::regclass::text AS partition FROM " +
        output.recovery.table +
        " ORDER BY created_at",
    );
    expect(rows.rows).toEqual([
      {
        tenant_id: "one",
        amount: "9007199254740993.123456",
        partition: output.recovery.partitionName,
      },
      {
        tenant_id: "one",
        amount: "7",
        partition: output.recovery.partitionName,
      },
    ]);
    expect((await recover()).status).toBe(409);
    expect(f.usage()).toHaveLength(3);
  } finally {
    f.close();
    server.close();
    server.closeAllConnections();
    await target.end();
    try {
      await source.query("DROP TABLE IF EXISTS public." + tableName);
      await source.query("DROP DATABASE IF EXISTS " + destination);
    } finally {
      await source.end();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}, 30000);
