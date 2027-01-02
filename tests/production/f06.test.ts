import { expect, it } from "vitest";
import { contract, openFixture } from "./http";
import { createF06Module } from "../../src/server/prod/routes/f06_route";
const input = {
  repoSlug: "example/project",
  headBranch: "work",
  operation: "pr_sync",
  targetCommitSha: "abc1234",
  candidates: [
    {
      sha: "abc1234",
      branch: "work",
      title: "Update index",
      lexicalRank: 1,
      recencyRank: 1,
    },
  ],
};
contract(createF06Module, input, { ...input, headBranch: "work2" });
it("rejects client-injected outages and fabricated completion status without changing persisted state", async () => {
  const f = await openFixture(createF06Module, ":memory:");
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
    expect(record.status).toBe("planned");
    expect(record.payload.plan).toMatchObject({
      rankedCommits: [expect.objectContaining({ sha: "abc1234" })],
    });
  } finally {
    f.close();
  }
});
