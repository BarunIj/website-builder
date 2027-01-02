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
  token?: string;
  send?: (url: string, init: RequestInit) => Promise<Response>;
  authorizedLocalOrigin?: string;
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

interface PreparedBranch {
  branch: string;
  commit: string;
  base: string;
  previous: string;
}
export async function publishPrepared(
  config: GitWorkspace,
  tenant: string,
  id: string,
  slug: string,
  plan: GitSyncPlanResult,
  local: PreparedBranch,
  signal?: AbortSignal,
) {
  const { root, token } = config;
  const key = sha256Checksum([tenant, slug, id]);
  if (
    !root ||
    !isAbsolute(root) ||
    !token?.trim() ||
    tenant !== config.tenant ||
    slug !== config.slug ||
    !/^[-a-z0-9_]+\/[a-z0-9_.-]+$/i.test(slug) ||
    local.branch !== "builder/" + key + "/" + plan.headBranch ||
    !/^[a-f0-9]{40}$/.test(local.commit)
  )
    throw new HttpError(503, "UNCONFIGURED", "Check repository credentials");
  const run = async (...args: string[]) =>
    (
      await execute(
        "git",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "push.followTags=false",
          ...args,
        ],
        {
          cwd: root,
          timeout: 15000,
          signal,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        },
      )
    ).stdout.trim();
  const stale = () =>
    new HttpError(409, "STALE_BRANCH", "Review the new remote revision");
  try {
    const remote = (
      await run("remote", "get-url", "--push", "--all", "origin")
    ).split("\n");
    if (
      remote.length !== 1 ||
      ![
        "https://github.com/" + slug + ".git",
        "https://github.com/" + slug,
        "git@github.com:" + slug + ".git",
        config.send &&
        config.authorizedLocalOrigin &&
        isAbsolute(config.authorizedLocalOrigin)
          ? config.authorizedLocalOrigin
          : undefined,
      ].includes(remote[0])
    )
      throw stale();
    const ref = "refs/heads/" + local.branch;
    await run("check-ref-format", ref);
    if ((await run("rev-parse", "--verify", ref)) !== local.commit)
      throw stale();
    const tip = async (name: string) =>
      (
        await run("ls-remote", "--heads", remote[0], "refs/heads/" + name)
      ).split("\t")[0];
    if (
      (await tip(plan.baseBranch)) !== local.base ||
      (plan.operation !== "branch_create" &&
        (await tip(plan.headBranch)) !== local.previous)
    )
      throw stale();
    const previous = await tip(local.branch);
    if (previous && previous !== local.commit) throw stale();
    if (!previous) await run("push", remote[0], local.commit + ":" + ref);
    if ((await tip(local.branch)) !== local.commit) throw stale();
    const api = "https://api.github.com/repos/" + slug + "/pulls";
    const send = config.send ?? fetch;
    const request = async (path: string, body?: object) => {
      const response = await send(api + path, {
        method: body ? "POST" : "GET",
        redirect: "error",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          accept: "application/vnd.github+json",
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw Error();
      return response.json();
    };
    const matches = await request(
      "?" +
        new URLSearchParams({
          state: "open",
          head: slug.split("/")[0] + ":" + local.branch,
          base: plan.baseBranch,
        }),
    );
    if (!Array.isArray(matches) || matches.length > 1) throw stale();
    const pull =
      matches[0] ??
      (await request("", {
        title: "Review " + plan.headBranch,
        head: local.branch,
        base: plan.baseBranch,
        body: "Prepared from verified revision " + local.commit,
      }));
    if (
      pull?.head?.sha !== local.commit ||
      pull.head.ref !== local.branch ||
      pull.base?.ref !== plan.baseBranch ||
      pull.base.sha !== local.base ||
      !Number.isSafeInteger(pull.number) ||
      pull.number < 1
    )
      throw stale();
    return {
      number: pull.number,
      url: "https://github.com/" + slug + "/pull/" + pull.number,
      commit: local.commit,
    };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(
      502,
      "PUBLISH_UNCONFIRMED",
      "Retry to reconcile the branch and pull request",
    );
  }
}
