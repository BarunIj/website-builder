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
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
it("compares real remote commits, preserves a safe ref on rollback and removes temporary worktrees", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-fixture-"));
  const root = join(dir, "workspace");
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "site"), "before");
  git("add", "site");
  git("commit", "-qm", "Initial");
  const first = git("rev-parse", "HEAD");
  git("checkout", "-qb", "work");
  writeFileSync(join(dir, "site"), "after");
  git("commit", "-qam", "Changed");
  const second = git("rev-parse", "HEAD");
  git("clone", "-q", dir, root);
  writeFileSync(join(root, "site"), "uncommitted work");
  let change: object | undefined,
    creates = 0;
  const f = await openFixture(
    (db) =>
      createF06Module(db, {
        root,
        tenant: "one",
        slug: input.repoSlug,
        token: "test-token",
        authorizedLocalOrigin: dir,
        send: async (url, init) => {
          expect(
            url.startsWith(
              "https://api.github.com/repos/example/project/pulls",
            ),
          ).toBe(true);
          if (init.method === "GET")
            return Response.json(change ? [change] : []);
          const { head, base } = JSON.parse(String(init.body));
          creates++;
          change = {
            number: 13,
            head: { ref: head, sha: git("rev-parse", "refs/heads/" + head) },
            base: { ref: base, sha: first },
          };
          return new Response(null, { status: 503 });
        },
      }),
    ":memory:",
  );
  try {
    for (const operation of ["pr_sync", "rollback"]) {
      const { record } = await (
        await f.call(
          "POST",
          "",
          {
            ...input,
            operation,
            targetCommitSha: second,
            rollbackTargetSha: first,
          },
          f.owner,
          { "idempotency-key": operation },
        )
      ).json();
      const path = "/" + record.id + "/materialize";
      expect(
        (await f.call("POST", path, { expectedVersion: 1 }, f.peer)).status,
      ).toBe(409);
      const response = await f.call("POST", path, { expectedVersion: 1 });
      expect(response.status).toBe(200);
      const { local } = await response.json();
      expect(git("-C", root, "rev-parse", local.safeRef)).toBe(second);
      expect(git("-C", root, "show", local.commit + ":site")).toBe(
        operation === "rollback" ? "before" : "after",
      );
      expect(local.ahead).toBeGreaterThan(0);
      if (operation === "pr_sync") {
        const publish = () =>
          f.call("POST", "/" + record.id + "/publish", { expectedVersion: 2 });
        git("update-ref", "refs/heads/main", second, first);
        expect((await publish()).status).toBe(409);
        expect(git("branch", "--list", local.branch)).toBe("");
        expect(creates).toBe(0);
        git("update-ref", "refs/heads/main", first, second);
        expect((await publish()).status).toBe(502);
        expect(git("rev-parse", "refs/heads/" + local.branch)).toBe(
          local.commit,
        );
        const retry = await publish();
        expect(retry.status).toBe(200);
        expect((await retry.json()).pull.number).toBe(13);
        expect(creates).toBe(1);
        expect(git("rev-parse", "main")).toBe(first);
      }
      expect((await f.call("POST", path, { expectedVersion: 1 })).status).toBe(
        409,
      );
    }
    expect(readFileSync(join(root, "site"), "utf8")).toBe("uncommitted work");
    expect(git("-C", root, "worktree", "list").split("\n")).toHaveLength(1);
    expect(git("rev-parse", "HEAD")).toBe(second);
  } finally {
    f.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
