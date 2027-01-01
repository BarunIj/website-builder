import { expect, it } from "vitest";
import { contract, openFixture } from "./http";
import { createF14Module } from "../../src/server/prod/routes/f14_route";
const input = {
  indexName: "handbook",
  documents: [{ docId: "d1", title: "Teams", content: "Billing settings" }],
  query: "billing",
};
contract(createF14Module, input, { ...input, indexName: "handbook-two" });
it("rejects client-injected outages and fabricated completion status without changing persisted state", async () => {
  const f = await openFixture(createF14Module, ":memory:");
  try {
    expect(
      (await f.call("POST", "", { ...input, simulateDegraded: true })).status,
    ).toBe(400);
    expect(f.usage()).toHaveLength(0);
    const response = await f.call("POST", "", input);
    expect(response.status).toBe(201);
    const { record } = (await response.json()) as {
      record: { id: string; status: string; payload: Record<string, unknown> };
    };
    expect(record.status).not.toBe("degraded_fallback");
    expect(
      (
        await f.call("PATCH", "/" + record.id, {
          expectedVersion: 1,
          status: "completed",
        })
      ).status,
    ).toBe(400);
    expect(f.usage()).toHaveLength(1);
    const query = { query: "billing" };
    expect((await f.call("POST", "/search", query, f.viewer)).status).toBe(403);
    expect(await (await f.call("POST", "/search", query)).json()).toMatchObject(
      { hits: [{ docId: "d1" }] },
    );
    expect(
      await (await f.call("POST", "/search", query, f.peer)).json(),
    ).toMatchObject({ hits: [] });
  } finally {
    f.close();
  }
});
it("checks grants before ranking and revokes stale searches and document batches atomically", async () => {
  const f = await openFixture(createF14Module, ":memory:");
  try {
    const other = await f.credential("one", "admin", "bob");
    const upload = (readers: string[], key: string, actor = f.owner) =>
      f.call(
        "POST",
        "",
        { ...input, documents: [{ ...input.documents[0], readers }] },
        actor,
        { "idempotency-key": key },
      );
    const search = async (token: string) =>
      (await f.call("POST", "/search", { query: "billing" }, token)).json();
    const a = (await (await upload(["bob"], "one")).json()) as {
      record: { id: string };
    };
    expect(await search(other)).toMatchObject({
      totalIndexed: 1,
      hits: [{ docId: "d1" }],
    });
    expect((await upload([], "bad", other)).status).toBe(403);
    const b = (await (await upload([], "two")).json()) as {
      record: { id: string };
    };
    expect(await search(other)).toMatchObject({ totalIndexed: 0, hits: [] });
    expect(
      await (await f.call("GET", "", undefined, other)).text(),
    ).not.toContain("Billing");
    const del = (id: string, token: string) =>
      f.call("DELETE", "/" + id, undefined, token, { "if-match": '"1"' });
    expect((await del(b.record.id, other)).status).toBe(403);
    expect((await del(a.record.id, f.owner)).status).toBe(200);
    expect(await search(f.owner)).toMatchObject({ totalIndexed: 1 });
    expect((await del(b.record.id, f.owner)).status).toBe(200);
    expect(await search(f.owner)).toMatchObject({ totalIndexed: 0, hits: [] });
  } finally {
    f.close();
  }
});
