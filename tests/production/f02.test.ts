import { expect, it } from "vitest";
import { contract, openFixture } from "./http";
import { createF02Module } from "../../src/server/prod/routes/f02_route";
const input = {
  prompt: "Name the value",
  targetModel: "gpt-5-codex",
  files: [
    {
      path: "src/a.ts",
      originalContent: "export const a=1",
      patchedContent: "export const b=1",
    },
  ],
};
contract(createF02Module, input, { ...input, prompt: "Rename the value" });
it("rejects client-injected outages and fabricated completion status without changing persisted state", async () => {
  const f = await openFixture(createF02Module, ":memory:");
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
    expect(record.payload.unifiedDiff).toContain("+export const b=1");
  } finally {
    f.close();
  }
});
