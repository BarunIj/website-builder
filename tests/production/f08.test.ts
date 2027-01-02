import { expect, it } from "vitest";
import { contract, openFixture } from "./http";
import { createF08Module } from "../../src/server/prod/routes/f08_route";
const input = {
  packageName: "@studio/heading",
  semver: "1.0.0",
  capabilities: ["dom-read"],
  bundleSource: "function onRender() { return { tag: 'section' }; }",
};
contract(createF08Module, input, { ...input, semver: "1.0.1" });
it("rejects client-injected outages and fabricated completion status without changing persisted state", async () => {
  const f = await openFixture(createF08Module, ":memory:");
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
    expect(record.payload.bundleSource).toBe(input.bundleSource);
    expect(record.payload.bundleIntegrityDigest).toMatch(/^[a-f0-9]{64}$/);
  } finally {
    f.close();
  }
});
