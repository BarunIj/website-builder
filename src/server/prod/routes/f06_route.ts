import { admin } from "../feature_http";
import { HttpError } from "../module_registry";
import { publishPrepared, materialize, type GitWorkspace } from "./f06_git";
import { websiteBuilderCoreF06StateF06 as table } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import type { FeatureModule } from "../module_registry";
import { GitBranchingPrSyncRollbackService } from "../../../../core/git/git_branching_pr_sync_rollback_service";
import {
  GitBranchPrSyncCreateSchema,
  GitBranchPrSyncPatchSchema,
} from "../../../../core/git/git_branching_pr_sync_rollback_schema";

// Review ranked commits from a submitted change set. A plan does not update a remote branch.
export function createF06Module(
  db: ProdDb,
  config: GitWorkspace = {
    root: process.env.BUILDER_GIT_ROOT,
    tenant: process.env.BUILDER_GIT_TENANT,
    slug: process.env.BUILDER_GIT_SLUG,
    token: process.env.BUILDER_GITHUB_TOKEN,
  },
): FeatureModule {
  const service = new GitBranchingPrSyncRollbackService(
    new DrizzleFeatureStateRepository(db, table),
    new DrizzleUsageLedgerRepository(db),
  );
  const mounted = featureHttp({
    db,
    table,
    prefix: "/api/v2/website_builder/git-branching-pr-sync-rollback",
    createSchema: GitBranchPrSyncCreateSchema.omit({
      simulateDegraded: true,
    }).strict(),
    patchSchema: GitBranchPrSyncPatchSchema.pick({
      expectedVersion: true,
    }).strict(),
    create: (args) => service.create(args),
    update: (args) => service.update(args),
    remove: (args) => service.softDelete(args),
    view(row) {
      return {
        id: row.id,
        version: row.version,
        status:
          row.status === "published" ||
          row.status === "materialized" ||
          row.status === "degraded_fallback"
            ? row.status
            : "planned",
        payload: JSON.parse(row.payloadJson),
      };
    },
  });
  return {
    ...mounted,
    async handle(req) {
      const match = /^\/([\w-]{1,128})\/(materialize|publish)$/.exec(req.path);
      if (!match || req.method !== "POST") return mounted.handle(req);
      admin(req.principal);
      if (req.url.search)
        throw new HttpError(400, "INVALID_QUERY", "Unexpected query");
      const { expectedVersion } = GitBranchPrSyncPatchSchema.pick({
        expectedVersion: true,
      })
        .strict()
        .parse(req.body);
      const repo = new DrizzleFeatureStateRepository(db, table);
      const { tenantId, actorId } = req.principal,
        id = match[1];
      const current = () => {
        const row = repo.findById(tenantId, id);
        if (!row || row.version !== expectedVersion)
          throw new HttpError(409, "STALE", "Refresh this plan");
        return row;
      };
      const payload = JSON.parse(current().payloadJson);
      if (match[2] === "publish") {
        if (!payload.local)
          throw new HttpError(
            409,
            "NOT_READY",
            "Prepare a branch before publishing",
          );
        if (payload.pull) return { status: 200, body: { pull: payload.pull } };
        const pull = await publishPrepared(
          config,
          tenantId,
          id,
          payload.repoSlug,
          payload.plan,
          payload.local,
          req.signal,
        );
        return db.transaction(() => {
          current();
          const saved = repo.updateWithOptimisticLock({
            tenantId,
            id,
            expectedVersion,
            status: "published",
            payload: { ...payload, pull, publishedBy: actorId },
          });
          if (!saved) throw new HttpError(409, "STALE", "Refresh this plan");
          return { status: 200, body: { pull, version: saved.version } };
        });
      }
      if (payload.local) return { status: 200, body: { local: payload.local } };
      const started = Date.now();
      const local = await materialize(
        config,
        tenantId,
        id,
        payload.repoSlug,
        payload.plan,
        req.signal,
      );
      return db.transaction(() => {
        current();
        const result = repo.updateWithOptimisticLock({
          tenantId,
          id,
          expectedVersion,
          status: "materialized",
          payload: { ...payload, local, actorId },
        });
        if (!result) throw new HttpError(409, "STALE", "Refresh this plan");
        new DrizzleUsageLedgerRepository(db).record({
          tenantId,
          actorId,
          featureId: "R36-F06",
          operation: "materialize",
          units: 1,
          latencyMs: Date.now() - started,
          statusCode: 200,
        });
        return { status: 200, body: { version: result.version, local } };
      });
    },
  };
}
