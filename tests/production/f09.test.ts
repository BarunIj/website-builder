import { it, expect } from "vitest";
import { contract, openFixture } from "./http";
import { createF09Module } from "../../src/server/prod/routes/f09_route";
const check = {
  checkSubject: "user:alice",
  checkObjectType: "project",
  checkObjectId: "p",
  checkRelation: "editor",
};
const tuple = {
  subject: "user:alice",
  objectType: "project",
  objectId: "p",
  objectTenantId: "one",
  relation: "editor",
};
const grant = { ...check, tuples: [tuple] };
contract((db) => createF09Module(db, null), grant, {
  ...grant,
  checkSubject: "user:bob",
});
it("rejects foreign grants, keeps unrelated grants and stops authorizing a revoked member", async () => {
  const f = await openFixture((db) => createF09Module(db, null), ":memory:");
  try {
    const allowed = async () =>
      (
        (await (await f.call("POST", "/check", check)).json()) as {
          allowed: boolean;
        }
      ).allowed;
    expect(await allowed()).toBe(false);
    expect(
      (
        await f.call("POST", "", {
          ...grant,
          tuples: [{ ...tuple, objectTenantId: "two" }],
        })
      ).status,
    ).toBe(403);
    expect(f.usage()).toHaveLength(0);
    const create = await f.call("POST", "", grant);
    const { record } = (await create.json()) as { record: { id: string } };
    expect(await allowed()).toBe(true);
    expect(
      (
        await f.call("POST", "", grant, f.owner, {
          "idempotency-key": "collision",
        })
      ).status,
    ).toBe(409);
    const other = { ...grant, tuples: [{ ...tuple, subject: "user:bob" }] };
    expect(
      (await f.call("POST", "", other, f.owner, { "idempotency-key": "other" }))
        .status,
    ).toBe(201);
    expect(
      (
        await f.call("DELETE", "/" + record.id, undefined, f.owner, {
          "if-match": '"1"',
        })
      ).status,
    ).toBe(200);
    expect(await allowed()).toBe(false);
    expect(
      await (
        await f.call("POST", "/check", { ...check, checkSubject: "user:bob" })
      ).json(),
    ).toMatchObject({ allowed: true });
    const replay = () => f.call("POST", "/outbox/replay", { limit: 100 });
    expect(await (await replay()).json()).toMatchObject({ replayedCount: 5 });
    expect(await (await replay()).json()).toMatchObject({ replayedCount: 0 });
  } finally {
    f.close();
  }
});
it("expires cached reads, forwards consistency tokens and never trusts cached writes during failure", async () => {
  let now = 1000,
    calls = 0,
    offline = false,
    denied = false;
  const bodies: string[] = [];
  const f = await openFixture(
    (db) =>
      createF09Module(
        db,
        {
          endpoint: "https://r22.invalid",
          token: "test",
          send: async (_url, init) => {
            calls++;
            bodies.push(String(init?.body));
            if (offline) throw new Error("offline");
            return Response.json({
              permissionship: denied
                ? "PERMISSIONSHIP_NO_PERMISSION"
                : "PERMISSIONSHIP_HAS_PERMISSION",
              checkedAt: { token: "zed-1" },
            });
          },
        },
        () => now,
      ),
    ":memory:",
  );
  try {
    expect((await f.call("GET")).status).toBe(200);
    denied = true;
    expect((await f.call("GET")).status).toBe(200);
    expect(calls).toBe(1);
    now += 60000;
    expect((await f.call("GET")).status).toBe(403);
    expect((await f.call("POST", "", grant)).status).toBe(403);
    denied = false;
    expect((await f.call("POST", "", grant)).status).toBe(201);
    expect(
      await (
        await f.call("POST", "/check", { ...check, consistencyToken: "zed-0" })
      ).json(),
    ).toMatchObject({ allowed: true, zedToken: "zed-1" });
    expect(JSON.parse(bodies.at(-1)!).consistency.atLeastAsFresh.token).toBe(
      "zed-0",
    );
    offline = true;
    for (let i = 0; i < 6; i++)
      expect((await f.call("POST", "", grant)).status).toBe(503);
    expect(calls).toBe(10);
    expect(f.usage()).toHaveLength(1);
  } finally {
    f.close();
  }
});

it("requires remote acknowledgement, reuses delivery IDs and reconciles revocations in tenant order", async () => {
  const writes: { operation: string; id: string; resource: string }[] = [];
  let failure = true;
  const f = await openFixture(
    (db) =>
      createF09Module(db, {
        endpoint: "https://r22.invalid",
        token: "test",
        send: async (url, init) => {
          const route = String(url);
          if (route.endsWith("/v1/permissions/check"))
            return Response.json({
              permissionship: "PERMISSIONSHIP_HAS_PERMISSION",
              checkedAt: { token: "rev" },
            });
          if (route !== "https://r22.invalid/v1/relationships/write")
            throw Error("unexpected service");
          const { updates } = JSON.parse(String(init?.body));
          writes.push({
            id: new Headers(init?.headers).get("idempotency-key")!,
            operation: updates[0].operation,
            resource: updates[0].relationship.resource.objectId,
          });
          if (failure) return Response.json({});
          return Response.json({ writtenAt: { token: "revision" } });
        },
      }),
    ":memory:",
  );
  try {
    const replay = () => f.call("POST", "/outbox/replay", { limit: 100 });
    expect(
      (await f.call("POST", "", { ...grant, tuples: [tuple, tuple] })).status,
    ).toBe(400);
    const { record } = await (await f.call("POST", "", grant)).json();
    expect(
      (await f.call("POST", "/outbox/replay", { limit: 100 }, f.viewer)).status,
    ).toBe(403);
    expect((await replay()).status).toBe(503);
    expect(writes).toHaveLength(1);
    expect(writes[0].operation).toBe("OPERATION_TOUCH");
    expect(writes[0].resource).toMatch(/^r22_[a-f0-9]{64}$/);
    expect(
      (
        await f.call("DELETE", "/" + record.id, undefined, f.owner, {
          "if-match": '"1"',
        })
      ).status,
    ).toBe(200);
    failure = false;
    const results = await Promise.all(
      [replay(), replay()].map(
        async (p) => (await (await p).json()).replayedCount,
      ),
    );
    expect(results.reduce((a, b) => a + b, 0)).toBe(2);
    expect(writes.map((w) => w.operation)).toEqual([
      "OPERATION_TOUCH",
      "OPERATION_DELETE",
      "OPERATION_DELETE",
    ]);
    expect(writes[0].id).toEqual(writes[1].id);
    expect(writes[2].id).not.toEqual(writes[0].id);
    expect(await (await replay()).json()).toMatchObject({ replayedCount: 0 });
  } finally {
    f.close();
  }
});
