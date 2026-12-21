import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createProdSqliteDb,
  DrizzleApiKeyRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import {
  sha256Hex,
  signBearerToken,
} from "../../src/server/auth/prod_auth_guard";
import {
  createFeatureServer,
  ModuleRegistry,
} from "../../src/server/prod/module_registry";
import {
  createF15Module,
  F15_PATH,
} from "../../src/server/prod/routes/f15_route";
import { TenantRateLimiter } from "../../src/server/prod/runtime_primitives";
import { generateIdorProbeMatrix } from "./automated_contract_load_regression_ci_suite_adapter";
import { R36_F15_CLOUDEVENT_TYPE } from "./automated_contract_load_regression_ci_suite_schema";

const contract = [
  {
    method: "GET",
    path: "/projects",
    requiredFields: ["id"],
    fieldTypes: { id: "string" },
  },
];
const report = {
  suiteName: "release",
  baselineContract: contract,
  candidateContract: contract,
  loadSamples: [{ endpoint: "/projects", statusCode: 200, latencyMs: 12 }],
  idorProbes: [
    {
      actorTenantId: "one",
      resourceTenantId: "one",
      expectedStatus: 200,
      observedStatus: 200,
    },
    {
      actorTenantId: "one",
      resourceTenantId: "two",
      expectedStatus: 403,
      observedStatus: 403,
    },
  ],
  pipelineDurationMs: 247,
};
const secret = randomBytes(32).toString("base64url");
const keys = Array.from({ length: 4 }, () => randomBytes(32).toString("hex"));
let dir: string,
  db: ProdDb,
  server: ReturnType<typeof createFeatureServer>,
  base: string;
async function start(capacity = 100) {
  db = createProdSqliteDb(join(dir, "fixtures.sqlite"));
  const apiKeyRepo = new DrizzleApiKeyRepository(db);
  const registry = new ModuleRegistry();
  const module = createF15Module(db);
  registry.registerFeatureModule(module);
  expect(() => registry.registerFeatureModule(module)).toThrow("duplicate");
  server = createFeatureServer({
    registry,
    auth: { apiKeyRepo, signingSecret: secret },
    limiter: new TenantRateLimiter(capacity, 0.001),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("No TCP port");
  base = "http://127.0.0.1:" + addr.port;
  return apiKeyRepo;
}
async function stop() {
  server.close();
  server.closeAllConnections();
  await once(server, "close");
  db.$client.close();
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "r36-f15-"));
  const api = await start();
  for (const [i, key] of keys.entries())
    await api.createKey({
      keyHash: sha256Hex(key),
      keyId: String(i),
      actorId: "actor" + i,
      tenantId: i === 1 ? "two" : "one",
      roles: [i === 2 ? "viewer" : i === 3 ? "editor" : "admin"],
    });
});
afterEach(async () => {
  await stop();
  rmSync(dir, { recursive: true, force: true });
});
const request = (
  path = "",
  method = "GET",
  body?: unknown,
  key = keys[0],
  extra: Record<string, string> = {},
) =>
  fetch(base + F15_PATH + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(key ? { "x-api-key": key } : {}),
      ...extra,
    },
    ...(body === undefined || method === "GET"
      ? {}
      : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
const submit = (input: unknown = report, id = "r1", key = keys[0]) =>
  request("", "POST", input, key, { "Idempotency-Key": id });
async function create() {
  const res = await submit();
  expect(res.status).toBe(201);
  const data = await res.json();
  expect(data.record.status).toBe("passed");
  expect(data.cloudEvent.type).toBe(R36_F15_CLOUDEVENT_TYPE);
  return data.record.id as string;
}

describe("F15 HTTP and migrated SQLite", () => {
  it("rejects spoofed, absent, wrong-role and ambiguous identities before writes", async () => {
    const anonymous = await request("", "GET", undefined, "");
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("cache-control")).toBe("no-store");
    for (const header of [
      "x-tenant-id",
      "x-actor-id",
      "x-actor-roles",
      "x-actor-permissions",
    ]) {
      expect(
        (await request("", "POST", report, keys[0], { [header]: "forged" }))
          .status,
      ).toBe(401);
    }
    expect((await submit(report, "bad", keys[2])).status).toBe(403);
    expect(
      (
        await request("", "GET", undefined, keys[0], {
          authorization: "Bearer token",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request("", "GET", undefined, keys[0], {
          origin: "https://untrusted.example",
        })
      ).status,
    ).toBe(403);
    const now = Math.floor(Date.now() / 1000);
    const token = signBearerToken(
      { tid: "one", sub: "actor", roles: ["viewer"], iat: now, exp: now + 60 },
      secret,
    );
    const alias = await fetch(base + "/api/v2/website_builder/f15", {
      headers: { authorization: "Bearer " + token },
    });
    expect(await alias.json()).toEqual({ items: [] });
  });
  it("serializes simultaneous retries, persists over restart and detects changed evidence", async () => {
    const pair = await Promise.all([submit(), submit()]);
    expect(pair.map((r) => r.status).sort()).toEqual([200, 201]);
    const rows = await Promise.all(pair.map((r) => r.json()));
    expect(rows[0].record.id).toBe(rows[1].record.id);
    expect(rows.filter((r) => r.cloudEvent)).toHaveLength(1);
    await stop();
    await start();
    expect((await submit({ ...report, suiteName: "changed" })).status).toBe(
      422,
    );
    expect((await submit()).status).toBe(200);
    expect((await submit(report, "r1", keys[1])).status).toBe(201);
    expect(
      new DrizzleUsageLedgerRepository(db)
        .listByTenant("one")
        .reduce((n, e) => n + e.units, 0),
    ).toBe(1);
  });
  it("checks real reads over a seeded matrix of tenant pairs", async () => {
    const tenants = ["one", "two"];
    const ids: Record<string, string> = {};
    for (const [i, t] of tenants.entries())
      ids[t] = (await (await submit(report, "run", keys[i])).json()).record.id;
    const observed: Record<string, number> = {};
    for (const actor of tenants)
      for (const resource of tenants) {
        const res = await request(
          "/" + ids[resource],
          "GET",
          undefined,
          keys[tenants.indexOf(actor)],
        );
        observed[actor + "/" + resource] = res.status;
        if (actor !== resource)
          expect(await res.text()).not.toContain(ids[resource]);
      }
    const probes = generateIdorProbeMatrix({
      tenantIds: tenants,
      seed: 2468,
      observeStatus: (a, r) => observed[a + "/" + r],
    });
    for (const probe of probes)
      expect(probe.observedStatus).toBe(probe.expectedStatus);
    for (const method of ["PATCH", "DELETE"])
      expect(
        (
          await request(
            "/" + ids.two,
            method,
            method === "PATCH" ? { expectedVersion: 1 } : undefined,
          )
        ).status,
      ).toBe(403);
    const stream = await request("/events");
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const text = await stream.text();
    expect(text).toContain(ids.one);
    expect(text).not.toContain(ids.two);
  });
  it("checks generated users and tenant boundaries with real HTTP credentials", async () => {
    const tenantIds = Array.from({ length: 8 }, (_, i) => "tenant-" + i);
    const owned = new Map<string, { id: string; token: string }>();
    const now = Math.floor(Date.now() / 1000);
    for (const tenant of tenantIds) {
      const token = signBearerToken(
        {
          tid: tenant,
          sub: "editor-" + tenant,
          roles: ["editor"],
          iat: now,
          exp: now + 120,
        },
        secret,
      );
      const created = await request("", "POST", report, "", {
        authorization: "Bearer " + token,
        "Idempotency-Key": "same-key",
      });
      expect(created.status).toBe(201);
      owned.set(tenant, { id: (await created.json()).record.id, token });
    }
    const cases = tenantIds.flatMap((actorTenantId) =>
      tenantIds.map((resourceTenantId) => ({
        actorTenantId,
        resourceTenantId,
        expectedStatus: actorTenantId === resourceTenantId ? 200 : 403,
      })),
    );
    expect(cases).toHaveLength(64);
    for (const { actorTenantId, resourceTenantId, expectedStatus } of cases) {
      const owner = owned.get(resourceTenantId)!;
      const actor = owned.get(actorTenantId)!;
      const response = await request("/" + owner.id, "GET", undefined, "", {
        authorization: "Bearer " + actor.token,
      });
      expect(response.status).toBe(expectedStatus);
      const text = await response.text();
      if (actorTenantId === resourceTenantId) expect(text).toContain(owner.id);
      else expect(text).not.toContain(owner.id);
    }
  });
  it("requires fresh revisions and preserves a tombstone on delete", async () => {
    const path = "/" + (await create());
    expect(
      (await request(path, "PATCH", { expectedVersion: 1, status: "passed" }))
        .status,
    ).toBe(400);
    expect((await request(path, "PATCH", { expectedVersion: 1 })).status).toBe(
      200,
    );
    expect((await request(path, "PATCH", { expectedVersion: 1 })).status).toBe(
      409,
    );
    expect((await request(path, "DELETE", undefined, keys[3])).status).toBe(
      403,
    );
    expect((await request(path, "DELETE")).status).toBe(428);
    expect(
      (await request(path, "DELETE", undefined, keys[0], { "if-match": '"1"' }))
        .status,
    ).toBe(409);
    expect(
      (await request(path, "DELETE", undefined, keys[0], { "if-match": '"2"' }))
        .status,
    ).toBe(200);
    expect((await submit()).status).toBe(410);
    expect((await request(path)).status).toBe(404);
    expect(await (await request()).json()).toEqual({ items: [] });
  });
  it("never reports success for missing measurements, latency violations or HTTP failures", async () => {
    const missing = await submit({ ...report, loadSamples: [] }, "empty");
    expect(missing.status).toBe(202);
    expect((await missing.json()).record.status).toBe("degraded_fallback");
    for (const [i, input] of [
      { pipelineDurationMs: 480000 },
      { loadSamples: [{ ...report.loadSamples[0], statusCode: 500 }] },
      {
        idorProbes: [
          { ...report.idorProbes[0], observedStatus: 403 },
          report.idorProbes[1],
        ],
      },
      { candidateContract: [] },
    ].entries()) {
      const res = await submit({ ...report, ...input }, "failed" + i);
      expect((await res.json()).record.status).toBe("failed");
    }
  });
  it("enforces bounded strict input and checks real schema changes", async () => {
    expect((await request("", "POST", report)).status).toBe(400);
    expect((await submit("{")).status).toBe(400);
    expect((await submit("x".repeat(1048577))).status).toBe(413);
    expect(
      (
        await request("", "POST", report, keys[0], {
          "content-type": "text/plain",
        })
      ).status,
    ).toBe(415);
    for (const data of [
      { tenantId: "two" },
      { maxPipelineDurationMs: 500000 },
      { baselineContract: [...contract, ...contract] },
      { baselineContract: [{ ...contract[0], requiredFields: ["missing"] }] },
      { idorProbes: [{ ...report.idorProbes[0], expectedStatus: 403 }] },
    ])
      expect((await submit({ ...report, ...data })).status).toBe(400);
    expect((await request("?limit=20000")).status).toBe(400);
    const result = await request("/schema-drift", "POST", {
      baselineContract: contract,
      candidateContract: [],
    });
    expect((await result.json()).drift.breakingChanges[0].kind).toBe(
      "removed_endpoint",
    );
  });
  it("rolls back failed usage writes and isolates tenant throttling", async () => {
    db.$client.exec(
      "CREATE TRIGGER fail_insert BEFORE INSERT ON prod_usage_ledger BEGIN SELECT RAISE(ABORT, 'test fault'); END",
    );
    expect((await submit()).status).toBe(503);
    expect(await (await request()).json()).toEqual({ items: [] });
    db.$client.exec("DROP TRIGGER fail_insert");
    await stop();
    await start(1);
    expect((await submit()).status).toBe(201);
    const limited = await request();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await request("", "GET", undefined, keys[1])).status).toBe(200);
  });
});
