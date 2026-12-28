import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { contract, openFixture } from "./http";
import { createF04Module } from "../../src/server/prod/routes/f04_route";
import { OneClickPostgresSupabaseAuthWiringService } from "../../core/one-click/one_click_postgres_supabase_auth_wiring_service";
import {
  createProdSqliteDb,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
} from "../../src/server/prod/db_repositories";
import { websiteBuilderCoreF04StateF04 as table } from "../../src/db/prod_schema";
import { provision, resources } from "../../core/one-click/postgres_adapter";
const url = process.env.WIRING_TEST_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname))
  throw Error("Set WIRING_TEST_URL to a dedicated local PostgreSQL instance");
const input = {
  projectName: "Garden",
  provider: "supabase",
  authStrategy: "oauth_pkce",
  enableRls: true,
  connectionUri: "secret://workspace",
  tables: ["projects", "users"],
};
const config = {
  encryptionKey: "a".repeat(32),
  url,
  expires: Date.now() + 120000,
};
contract((db) => createF04Module(db, config), input, {
  ...input,
  projectName: "Studio",
});
it("denies bad identifiers, unprotected tables, raw credentials and expired grants", async () => {
  const f = await openFixture(
    (db) => createF04Module(db, { ...config, expires: 1 }),
    ":memory:",
  );
  try {
    for (const bad of [
      { tables: ["bad;sql"] },
      { tables: ["dup", "dup"] },
      { enableRls: false },
      { connectionUri: "postgres://user:password@127.0.0.1" },
    ]) {
      expect((await f.call("POST", "", { ...input, ...bad })).status).toBe(400);
    }
    const { record } = await (await f.call("POST", "", input)).json();
    expect(
      (
        await f.call("POST", "/" + record.id + "/provision", {
          expectedVersion: 1,
        })
      ).status,
    ).toBe(403);
    expect(
      await (await f.call("GET", "/" + record.id + "/events")).text(),
    ).toContain(record.id);
  } finally {
    f.close();
  }
});
it("applies both policies as a restricted role before marking the plan wired and denies another workspace", async () => {
  const f = await openFixture((db) => createF04Module(db, config), ":memory:");
  try {
    const { record } = await (await f.call("POST", "", input)).json();
    const path = "/" + record.id + "/provision",
      params = { expectedVersion: 1 };
    expect((await f.call("POST", path, params, f.peer)).status).toBe(404);
    expect((await f.call("POST", path, params, f.viewer)).status).toBe(403);
    const result = await f.call("POST", path, params);
    expect(await result.json()).toMatchObject({
      verified: 2,
      ...resources("one", record.id),
    });
    expect((await f.call("POST", path, params)).status).toBe(409);
    expect(await (await f.call("GET", "/" + record.id)).text()).toContain(
      "wired",
    );
    expect(JSON.stringify(f.usage())).not.toContain(url);
  } finally {
    f.close();
  }
});
it("rolls back a mid-plan DDL failure and leaves no partially-created role or schema", async () => {
  const db = createProdSqliteDb();
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
    const repo = new DrizzleFeatureStateRepository(db, table),
      ledger = new DrizzleUsageLedgerRepository(db);
    const service = new OneClickPostgresSupabaseAuthWiringService(
      repo,
      ledger,
      config,
    );
    const actor = { tenantId: "one", actorId: "alice" },
      args = { ...actor, idempotencyKey: "key", input };
    const { record } = service.create(args);
    expect(service.create(args).deduplicated).toBe(true);
    const id = randomUUID(),
      names = resources("one", id);
    await expect(
      provision(
        url,
        "one",
        id,
        { ...record.plan, tables: ["projects", "projects"] },
        config.expires,
      ),
    ).rejects.toThrow();
    expect(
      (
        await client.query("SELECT 1 FROM pg_namespace WHERE nspname=$1", [
          names.schema,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await client.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [
          names.role,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      service.getById({ ...actor, id: record.id })?.plan.authScaffold
        .pkceRequired,
    ).toBe(true);
    expect(service.list(actor)).toHaveLength(1);
    expect(service.findOwnerTenantById(record.id)).toBe("one");
    expect(service.streamSse({ ...actor, id: "missing" })).toBeNull();
    expect(
      service.update({
        ...actor,
        id: "missing",
        patch: { expectedVersion: 1 },
      }),
    ).toBeNull();
    expect(
      service.create({
        ...args,
        idempotencyKey: "degrade",
        input: { ...input, simulateDegraded: true },
      }).record.status,
    ).toBe("degraded_fallback");
    const weak = new OneClickPostgresSupabaseAuthWiringService(repo, ledger, {
      encryptionKey: "short",
    });
    expect(() => weak.create({ ...args, idempotencyKey: "weak" })).toThrow();
  } finally {
    await client.end();
    db.$client.close();
  }
});
