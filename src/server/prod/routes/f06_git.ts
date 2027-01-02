import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { HttpError } from "../module_registry";
import { sha256Checksum } from "../runtime_primitives";
import type { GitSyncPlanResult } from "../../../../core/git/git_branching_pr_sync_rollback_adapter";

const execute = promisify(execFile);
export interface GitWorkspace {
  root?: string;
  tenant?: string;
  slug?: string;
}
export async function materialize(
  config: GitWorkspace,
  tenantId: string,
  id: string,
  slug: string,
  plan: GitSyncPlanResult,
  signal?: AbortSignal,
) {
  const root = config.root;
  if (
    !root ||
    !isAbsolute(root) ||
    config.tenant !== tenantId ||
    config.slug !== slug
  )
    throw new HttpError(
      503,
      "UNCONFIGURED",
      "No workspace configured for this repository",
    );
  const {
    headBranch,
    baseBranch,
    targetCommitSha,
    rollbackTargetSha,
    operation,
  } = plan;
  const rollback = operation === "rollback";
  if (
    plan.deterministicFallback ||
    [baseBranch, headBranch].some(
      (b) => !b || !/^[a-zA-Z0-9_][a-zA-Z0-9._/-]{0,127}$/.test(b),
    ) ||
    headBranch === baseBranch ||
    ["main", "master"].includes(headBranch) ||
    !/^([a-f0-9]{7,40})$/.test(targetCommitSha) ||
    (rollback && !/^[a-f0-9]{7,40}$/.test(rollbackTargetSha ?? ""))
  )
    throw new HttpError(
      400,
      "INVALID_PLAN",
      "Use valid, distinct Git branches and commits",
    );
  const run = async (cwd: string, ...args: string[]) =>
    (
      await execute(
        "git",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "commit.gpgSign=false",
          "-c",
          "user.name=Workspace Builder",
          "-c",
          "user.email=workspace@localhost",
          ...args,
        ],
        {
          cwd,
          signal,
          timeout: 15000,
          maxBuffer: 262144,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        },
      )
    ).stdout.trim();
  const key = sha256Checksum([tenantId, slug, id]);
  const prefix = "refs/builder/" + key;
  const parent = await mkdtemp(join(tmpdir(), "builder-"));
  const dir = join(parent, "tree");
  let mounted = false;
  try {
    for (const branch of [headBranch, baseBranch])
      await run(root, "check-ref-format", "refs/heads/" + branch);
    const branchCreate = operation === "branch_create";
    const refs = ["refs/heads/" + baseBranch + ":" + prefix + "/base"];
    if (!branchCreate)
      refs.push("refs/heads/" + headBranch + ":" + prefix + "/head");
    await run(
      root,
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "origin",
      ...refs,
    );
    const base = await run(root, "rev-parse", prefix + "/base");
    const head = branchCreate
      ? base
      : await run(root, "rev-parse", prefix + "/head");
    const target = await run(
      root,
      "rev-parse",
      "--verify",
      targetCommitSha + "^{commit}",
    );
    await run(root, "merge-base", "--is-ancestor", target, head);
    if (!branchCreate && target !== head) throw Error();
    const safeRef = prefix + "/safe";
    const prior = await run(
      root,
      "for-each-ref",
      "--format=%(objectname)",
      safeRef,
    );
    if (!prior) await run(root, "update-ref", safeRef, head, "0".repeat(40));
    else if (prior !== head) throw Error();
    await run(root, "worktree", "add", "--detach", dir, rollback ? head : base);
    mounted = true;
    if (rollback) {
      const restore = await run(
        dir,
        "rev-parse",
        "--verify",
        rollbackTargetSha + "^{commit}",
      );
      await run(dir, "merge-base", "--is-ancestor", restore, head);
      await run(
        dir,
        "restore",
        "--source=" + restore,
        "--staged",
        "--worktree",
        "--",
        ".",
      );
    } else if (branchCreate) {
      await run(dir, "checkout", "--detach", target);
    } else {
      await run(dir, "merge", "--squash", "--no-commit", head);
    }
    if (!branchCreate)
      await run(
        dir,
        "commit",
        "-m",
        (rollback ? "Restore " : "Sync ") + headBranch + " for " + id,
      );
    const commit = await run(dir, "rev-parse", "HEAD");
    const branch = "builder/" + key + "/" + headBranch;
    const ref = "refs/heads/" + branch;
    const existing = await run(
      root,
      "for-each-ref",
      "--format=%(objectname)",
      ref,
    );
    if (existing) {
      if (
        (await run(root, "rev-parse", existing + "^{tree}")) !==
        (await run(root, "rev-parse", commit + "^{tree}"))
      )
        throw Error();
    } else await run(root, "update-ref", ref, commit, "0".repeat(40));
    const [behind, ahead] = (
      await run(root, "rev-list", "--left-right", "--count", base + "..." + ref)
    )
      .split(/\s+/)
      .map(Number);
    return {
      branch,
      commit: existing || commit,
      base,
      safeRef,
      previous: head,
      behind,
      ahead,
    };
  } catch {
    throw new HttpError(
      409,
      "GIT_CONFLICT",
      "Verify origin, commit ancestry and worktree conflicts",
    );
  } finally {
    if (mounted)
      await execute(
        "git",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "worktree",
          "remove",
          "--force",
          dir,
        ],
        { cwd: root, timeout: 5000 },
      ).catch(() => undefined);
    await rm(parent, { recursive: true, force: true });
  }
}
