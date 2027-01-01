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
