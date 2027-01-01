import { websiteBuilderCoreF02StateF02 as table } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import type { FeatureModule } from "../module_registry";
import { R38MultiModelCodingRouterDiffsService } from "../../../../core/r38/r38_multi_model_coding_router_diffs_service";
import {
  R38RouterCreateSchema,
  R38RouterPatchSchema,
} from "../../../../core/r38/r38_multi_model_coding_router_diffs_schema";

// Review submitted files. The diff is calculated locally. No model is invoked by this endpoint.
export function createF02Module(db: ProdDb): FeatureModule {
  const service = new R38MultiModelCodingRouterDiffsService(
    new DrizzleFeatureStateRepository(db, table),
    new DrizzleUsageLedgerRepository(db),
  );
  const mounted = featureHttp({
    db,
    table,
    prefix: "/api/v2/website_builder/r38-multi-model-coding-router-diffs",
    createSchema: R38RouterCreateSchema.omit({
      simulateDegraded: true,
    }).strict(),
    patchSchema: R38RouterPatchSchema.pick({
      expectedVersion: true,
      notes: true,
    }).strict(),
    create: (args) => service.create(args),
    update: (args) => service.update(args),
    remove: (args) => service.softDelete(args),
    view(row) {
      return {
        id: row.id,
        version: row.version,
        status: row.status === "routed" ? "diff_ready" : row.status,
        payload: JSON.parse(row.payloadJson),
      };
    },
  });
  return mounted;
}
