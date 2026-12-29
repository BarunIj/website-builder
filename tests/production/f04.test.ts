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

import { createHmac } from "node:crypto";
import { review, reviewSchema } from "../../core/one-click/wiring_review";
it("grounds structured reviews, rejects invented tables and retries a signed callback without another DDL operation", async () => {
  const callbacks: { id: string; valid: boolean; body: string }[] = [];
  const prompts: string[] = [];
  const secret = "w".repeat(32);
  let invented = false;
  const f = await openFixture(
    (db) =>
      createF04Module(db, config, {
        model: {
          url: "https://router.invalid/complete",
          key: "model",
          providers: ["google"],
        },
        callback: {
          url: "https://hooks.invalid/wired",
          key: secret,
          tenant: "one",
        },
        send: async (url, init) => {
          const body = String(init?.body);
          const headers = new Headers(init?.headers);
          if (String(url) === "https://router.invalid/complete") {
            prompts.push(body);
            return Response.json({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      tables: [
                        {
                          table: invented ? "rogue" : "projects",
                          category: "application",
                          confidence: 0.87,
                        },
                        {
                          table: "users",
                          category: "identity",
                          confidence: 0.97,
                        },
                      ],
                    }),
                  },
                },
              ],
            });
          }
          if (String(url) !== "https://hooks.invalid/wired")
            throw Error("unexpected endpoint");
          const signature = createHmac("sha256", secret)
            .update(headers.get("x-wiring-timestamp") + "." + body)
            .digest("hex");
          callbacks.push({
            id: headers.get("idempotency-key")!,
            valid: headers.get("x-wiring-signature") === signature,
            body,
          });
          return new Response(null, {
            status: callbacks.length === 1 ? 503 : 204,
          });
        },
      }),
    ":memory:",
  );
  try {
    const schema = await (await f.call("GET", "/schema")).json();
    expect(schema).toMatchObject({ version: 2, review: { type: "object" } });
    expect(
      (
        await f.call("POST", "", {
          ...input,
          webhookUrl: "https://other.invalid/",
        })
      ).status,
    ).toBe(400);
    const { record } = await (await f.call("POST", "", input)).json();
    const path = "/" + record.id;
    const version = { expectedVersion: 1 };
    expect(
      (await f.call("POST", path + "/analyze", version, f.peer)).status,
    ).toBe(404);
    const evidence = await (
      await f.call("POST", path + "/analyze", version)
    ).json();
    expect(evidence.engine).toBe("R38");
    expect(evidence.tables[0].confidence).toBe(0.65);
    expect(
      evidence.source.slice(
        evidence.tables[1].span.start,
        evidence.tables[1].span.end,
      ),
    ).toEqual("users");
    expect(prompts[0]).not.toMatch(/Garden|secret:|workspace|DATABASE_URL/);
    invented = true;
    expect(
      await (await f.call("POST", path + "/analyze", version)).json(),
    ).toMatchObject({ engine: "local" });
    expect((await f.call("POST", path + "/notify", version)).status).toBe(409);
    const result = await (
      await f.call("POST", path + "/provision", version)
    ).json();
    expect(result).toMatchObject({ verified: 2, callback: "retry" });
    expect(
      (await f.call("POST", path + "/notify", { expectedVersion: 2 }, f.peer))
        .status,
    ).toBe(404);
    expect(
      await (
        await f.call("POST", path + "/notify", { expectedVersion: 2 })
      ).json(),
    ).toEqual({ callback: "delivered" });
    expect(callbacks).toHaveLength(2);
    expect(callbacks[0]).toEqual(callbacks[1]);
    expect(callbacks[0].valid).toBe(true);
    expect(callbacks[0].body).not.toMatch(/secret:|postgres:|users|projects/);
    expect(JSON.parse(callbacks[0].body).id).toBe(callbacks[0].id);
    expect((await (await f.call("GET", path)).json()).record.version).toBe(2);
    const plan = JSON.parse(
      new DrizzleFeatureStateRepository(f.db, table).findById("one", record.id)!
        .payloadJson,
    );
    const local: number[] = [],
      structured: number[] = [];
    invented = false;
    const model = {
      url: "https://router.invalid",
      key: "test",
      providers: ["google"],
    };
    for (let i = 0; i < 100; i++) {
      let start = performance.now();
      const fallback = await review(plan, "one", {});
      local.push(performance.now() - start);
      expect(fallback).toEqual(await review(plan, "one", {}));
      start = performance.now();
      const output = await review(plan, "one", {
        model,
        send: async () =>
          Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    tables: plan.tables.map((table: string) => ({
                      table,
                      category: "application",
                      confidence: 0.5,
                    })),
                  }),
                },
              },
            ],
          }),
      });
      structured.push(performance.now() - start);
      expect(output.engine).toBe("R38");
      expect(
        reviewSchema.safeParse({
          tables: output.tables.map(({ table, confidence, category }) => ({
            table,
            confidence,
            category,
          })),
        }).success,
      ).toBe(true);
    }
    expect(local.sort((a, b) => a - b)[94]).toBeLessThan(35);
    expect(structured.sort((a, b) => a - b)[94]).toBeLessThan(950);
    console.info("Wiring p95 ms", { local: local[94], mock: structured[94] });
  } finally {
    f.close();
  }
}, 15000);
