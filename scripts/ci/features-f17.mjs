import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { Client } from "pg";
import { expect } from "@playwright/test";

const database = process.env.WIRING_TEST_URL;
if (
  !database ||
  !["127.0.0.1", "localhost"].includes(new URL(database).hostname)
)
  throw Error("F17 requires a disposable loopback Postgres");
const dbName = "f17_browser_" + randomUUID().replaceAll("-", "");
const isolated = new URL(database);
isolated.pathname = "/" + dbName;
const secret = randomUUID();
let stored;
const store = createServer(async (req, res) => {
  if (req.headers.authorization !== "Bearer " + secret) {
    res.writeHead(403).end();
    return;
  }
  if (req.method === "PUT" && req.headers["if-none-match"] === "*") {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    if (stored) {
      res.writeHead(412).end();
      return;
    }
    stored = { path: req.url, bytes: Buffer.concat(chunks) };
    res.writeHead(201).end();
  } else if (req.method === "GET" && stored?.path === req.url) {
    res.writeHead(200).end(stored.bytes);
  } else res.writeHead(404).end();
});
store.listen(0, "127.0.0.1");
await once(store, "listening");
store.unref();

export function setup(env) {
  Object.assign(env, {
    F17_SOURCE_DATABASE_URL: isolated.href,
    F17_RESTORE_DATABASE_URL: isolated.href,
    F17_SOURCE_TABLE: "events_log",
    F17_OBJECT_PREFIX: "http://127.0.0.1:" + store.address().port + "/objects",
    F17_OBJECT_TOKEN: secret,
  });
}
export async function afterUpdate({ row, page, refresh, code }) {
  const admin = new Client({ connectionString: database });
  const source = new Client({ connectionString: isolated.href });
  await admin.connect();
  try {
    await admin.query("CREATE DATABASE " + dbName);
    await source.connect();
    await source.query(
      "CREATE TABLE public.events_log (tenant_id text,created_at timestamptz,detail text)",
    );
    const backup = row.getByRole("button", { name: "Back up partition" });
    // No snapshot may be claimed for an empty tenant partition.
    await backup.click();
    await expect(page.getByRole("alert")).toContainText(
      "Storage verification failed",
    );
    await source.query(
      "INSERT INTO public.events_log VALUES ($1,'2026-12-05T10:00:00Z','kept'),('not-this-tenant','2026-12-04T10:00:00Z','excluded')",
      [code],
    );
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(row.getByRole("heading")).toContainText("verified · v3");
    await source.query("DROP TABLE public.events_log");
    const response = page.waitForResponse((r) => r.url().endsWith("/restore"));
    await row
      .getByRole("button", { name: "Restore to isolated table" })
      .click();
    const result = await (await response).json();
    expect(result.recovery.table).toMatch(
      /^f17_restore\.recovery_[0-9a-f]{32}$/,
    );
    expect(result.recovery.rowCount).toBe(1);
    expect(
      (
        await source.query(
          "SELECT document->>'detail' AS detail FROM " + result.recovery.table,
        )
      ).rows,
    ).toEqual([{ detail: "kept" }]);
    await refresh.click();
    await expect(row.getByRole("heading")).toContainText("restored · v4");
  } finally {
    store.close();
    store.closeAllConnections();
    await source.end();
    try {
      await admin.query("DROP DATABASE IF EXISTS " + dbName);
    } finally {
      await admin.end();
    }
  }
}
