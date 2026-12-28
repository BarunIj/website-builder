import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import {
  createProdSqliteDb,
  DrizzleApiKeyRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  createFeatureServer,
  ModuleRegistry,
  type FeatureModule,
} from "../../src/server/prod/module_registry";
import { sha256Hex } from "../../src/server/auth/prod_auth_guard";
import { TenantRateLimiter } from "../../src/server/prod/runtime_primitives";

export async function openFixture(
  factory: (db: ProdDb) => FeatureModule,
  file: string,
  capacity = 100,
) {
  const db = createProdSqliteDb(file);
  const repo = new DrizzleApiKeyRepository(db);
  const registry = new ModuleRegistry();
  const mod = factory(db);
  registry.registerFeatureModule(mod);
  const base = mod.prefixes[0];
  const server = createFeatureServer({
    registry,
    auth: { apiKeyRepo: repo },
    limiter: new TenantRateLimiter(capacity, 0.001),
    assets: new Map([
      ["/app", { type: "text/plain", data: Buffer.from("ok") }],
    ]),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No local listener");
  const origin = "http://127.0.0.1:" + address.port;
  const credential = async (
    tenantId: string,
    role: "owner" | "viewer" | "admin",
    actorId = "alice",
  ) => {
    const token = randomUUID();
    await repo.createKey({
      keyId: randomUUID(),
      tenantId,
      actorId,
      roles: [role],
      keyHash: sha256Hex(token),
    });
    return token;
  };
  const owner = await credential("one", "owner"),
    peer = await credential("two", "owner"),
    viewer = await credential("one", "viewer");
  const call = async (
    method: string,
    path = "",
    payload?: unknown,
    token: string = owner,
    headers: Record<string, string> = {},
  ) =>
    fetch(origin + base + path, {
      method,
      headers: {
        "content-type": "application/json",
        "idempotency-key": "receipt",
        "x-api-key": token,
        ...headers,
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
  const usage = () => new DrizzleUsageLedgerRepository(db).listByTenant("one");
  return {
    db,
    origin,
    base,
    call,
    owner,
    peer,
    viewer,
    usage,
    credential,
    registry,
    mod,
    close: () => {
      server.close();
      server.closeAllConnections();
      db.$client.close();
    },
  };
}

export function contract(
  factory: (db: ProdDb) => FeatureModule,
  input: Record<string, unknown>,
  different: Record<string, unknown>,
  patch: Record<string, unknown> = {},
) {
  describe("authenticated durable HTTP contract", () => {
    it("denies malformed, oversized, ambiguous and unauthorized requests before mutation", async () => {
      const f = await openFixture(factory, ":memory:");
      try {
        const { call, owner, origin, base } = f;
        expect(() => f.registry.registerFeatureModule(f.mod)).toThrow(
          /duplicate/,
        );
        expect(await (await fetch(origin + "/app")).text()).toBe("ok");
        expect((await fetch(origin + "/unknown")).status).toBe(404);
        expect((await fetch(origin + base)).status).toBe(401);
        expect((await call("POST", "", input, f.viewer)).status).toBe(403);
        expect(
          (await call("POST", "", input, owner, { "x-tenant-id": "two" }))
            .status,
        ).toBe(401);
        expect(
          (
            await call("POST", "", input, owner, {
              authorization: "Bearer invalid",
            })
          ).status,
        ).toBe(400);
        expect(
          (
            await call("POST", "", input, owner, {
              origin: "https://other.invalid",
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await call("POST", "", input, owner, {
              "content-type": "text/plain",
            })
          ).status,
        ).toBe(415);
        expect((await call("POST", "", { ...input, extra: true })).status).toBe(
          400,
        );
        expect(
          (await call("POST", "", input, owner, { "idempotency-key": "" }))
            .status,
        ).toBe(400);
        expect((await call("POST", "", "x".repeat(1048577))).status).toBe(413);
        expect(
          (
            await fetch(origin + base, {
              method: "POST",
              body: "{",
              headers: {
                "content-type": "application/json",
                "x-api-key": owner,
              },
            })
          ).status,
        ).toBe(400);
        expect((await call("GET", "?unsafe=1")).status).toBe(400);
        expect((await call("GET", "/other/path")).status).toBe(404);
        expect((await call("GET", "/missing")).status).toBe(404);
        expect(f.usage()).toHaveLength(0);
      } finally {
        f.close();
      }
    });
    it("rolls back on ledger failure, serializes retries, persists across restart and rejects stale updates", async () => {
      const dir = mkdtempSync(join(tmpdir(), "feature-")),
        file = join(dir, "app.sqlite");
      let f = await openFixture(factory, file);
      try {
        f.db.$client.exec(
          "CREATE TRIGGER deny_ledger BEFORE INSERT ON prod_usage_ledger BEGIN SELECT RAISE(ABORT,'ledger failure'); END",
        );
        const error = await f.call("POST", "", input);
        expect(error.status).toBe(500);
        expect(await error.text()).not.toContain("ledger failure");
        expect(await (await f.call("GET")).json()).toEqual({ items: [] });
        expect(f.usage()).toHaveLength(0);
        f.db.$client.exec("DROP TRIGGER deny_ledger");
        const replies = await Promise.all(
          Array.from({ length: 5 }, () => f.call("POST", "", input)),
        );
        expect(replies.map((r) => r.status).sort()).toEqual([
          200, 200, 200, 200, 201,
        ]);
        const rows = await Promise.all(
          replies.map(
            async (r) =>
              ((await r.json()) as { record: { id: string; version: number } })
                .record,
          ),
        );
        const { id } = rows[0];
        expect(new Set(rows.map((r) => r.id))).toEqual(new Set([id]));
        expect(f.usage()).toHaveLength(1);
        f.close();
        f = await openFixture(factory, file);
        const path = "/" + id;
        expect((await f.call("GET", path)).status).toBe(200);
        expect((await f.call("GET", path, undefined, f.peer)).status).toBe(403);
        expect(
          (
            await f.call("DELETE", path, undefined, f.peer, {
              "if-match": '"1"',
            })
          ).status,
        ).toBe(403);
        expect((await f.call("POST", "", different)).status).toBe(422);
        expect(f.usage()).toHaveLength(1);
        expect(
          (await f.call("PATCH", path, { ...patch, expectedVersion: 1 }))
            .status,
        ).toBe(200);
        expect(
          (await f.call("PATCH", path, { ...patch, expectedVersion: 1 }))
            .status,
        ).toBe(409);
        expect(
          (
            await f.call("DELETE", path, undefined, f.owner, {
              "if-match": '"1"',
            })
          ).status,
        ).toBe(409);
        expect(
          (
            await f.call("DELETE", path, undefined, f.owner, {
              "if-match": '"2"',
            })
          ).status,
        ).toBe(200);
        expect((await f.call("GET", path)).status).toBe(404);
        expect((await f.call("POST", "", input)).status).toBe(409);
        expect(f.usage()).toHaveLength(3);
      } finally {
        f.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
    it("exhausts only the caller tenant", async () => {
      const f = await openFixture(factory, ":memory:", 1);
      try {
        expect((await f.call("GET")).status).toBe(200);
        const denied = await f.call("POST", "", input);
        expect(denied.status).toBe(429);
        expect(Number(denied.headers.get("retry-after"))).toBeGreaterThan(0);
        expect((await f.call("GET", "", undefined, f.peer)).status).toBe(200);
        expect(f.usage()).toHaveLength(0);
      } finally {
        f.close();
      }
    });
  });
}
