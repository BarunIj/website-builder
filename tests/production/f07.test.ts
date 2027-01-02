import { expect, it } from "vitest";
import { contract, openFixture } from "./http";
import { createF07Module } from "../../src/server/prod/routes/f07_route";
const input = {
  projectId: "site",
  targetProvider: "vercel",
  region: "iad",
  artifactDigest:
    "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
};
contract(createF07Module, input, { ...input, projectId: "site-two" });
it("rejects client-injected outages and fabricated completion status without changing persisted state", async () => {
  const f = await openFixture(createF07Module, ":memory:");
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
    expect(record.payload.artifactDigest).toBe(input.artifactDigest);
    expect(record.payload).not.toHaveProperty("deploymentUrl");
  } finally {
    f.close();
  }
});
