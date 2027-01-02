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
export function createF06Module(db: ProdDb): FeatureModule {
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
        status: row.status === "degraded_fallback" ? row.status : "planned",
        payload: JSON.parse(row.payloadJson),
      };
    },
  });
  return mounted;
}
