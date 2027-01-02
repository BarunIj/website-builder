import { websiteBuilderCoreF07StateF07 as table } from "../../../db/prod_schema";
import {
  DrizzleDurableQueueRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import type { FeatureModule } from "../module_registry";
import { OneClickCloudEdgeDeploymentBridgeService } from "../../../../core/one-click/one_click_cloud_edge_deployment_bridge_service";
import {
  CloudEdgeDeployCreateSchema,
  CloudEdgeDeployPatchSchema,
} from "../../../../core/one-click/one_click_cloud_edge_deployment_bridge_schema";
import { and, eq, sql } from "drizzle-orm";
import { websiteBuilderF07DurableQueue as queue } from "../../../db/prod_schema";

// Submitting a deployment persists a queue item. Delivery requires a separate authenticated worker. A queued job is not a deployment receipt.
export function createF07Module(db: ProdDb): FeatureModule {
  const service = new OneClickCloudEdgeDeploymentBridgeService(
    new DrizzleFeatureStateRepository(db, table),
    new DrizzleUsageLedgerRepository(db),
    { durableQueue: new DrizzleDurableQueueRepository(db) },
  );
  const mounted = featureHttp({
    db,
    table,
    prefix: "/api/v2/website_builder/one-click-cloud-edge-deployment-bridge",
    createSchema: CloudEdgeDeployCreateSchema.omit({
      simulateDegraded: true,
      webhookUrl: true,
    }).strict(),
    patchSchema: CloudEdgeDeployPatchSchema.pick({
      expectedVersion: true,
    }).strict(),
    create: (args) => service.create(args),
    update: (args) => service.update(args),
    remove: (args) => {
      db.delete(queue)
        .where(
          and(
            eq(queue.tenantId, args.tenantId),
            eq(queue.status, "pending"),
            sql`json_extract(${queue.payloadJson}, '$.deploymentId') = ${args.id}`,
          ),
        )
        .run();
      service.softDelete(args);
    },
    view(row) {
      const {
        projectId,
        targetProvider,
        region,
        artifactDigest,
        deploymentDigest,
      } = JSON.parse(row.payloadJson);
      return {
        id: row.id,
        version: row.version,
        status: row.status,
        payload: {
          projectId,
          targetProvider,
          region,
          artifactDigest,
          deploymentDigest,
        },
      };
    },
  });
  return mounted;
}
