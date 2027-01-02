import { websiteBuilderCoreF08StateF08 as table } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import type { FeatureModule } from "../module_registry";
import { ReusableComponentStarterRegistryService } from "../../../../core/reusable/reusable_component_starter_registry_service";
import {
  ReusableRegistryCreateSchema,
  ReusableRegistryPatchSchema,
} from "../../../../core/reusable/reusable_component_starter_registry_schema";
import { isSandboxPolicyViolationError } from "../../../../core/reusable/reusable_component_starter_registry_adapter";
import { HttpError } from "../module_registry";
import { sha256Checksum } from "../runtime_primitives";

// This endpoint stores the component and its digest. It never executes submitted JavaScript.
export function createF08Module(db: ProdDb): FeatureModule {
  const service = new ReusableComponentStarterRegistryService(
    new DrizzleFeatureStateRepository(db, table),
    new DrizzleUsageLedgerRepository(db),
  );
  const mounted = featureHttp({
    db,
    table,
    prefix: "/api/v2/website_builder/reusable-component-starter-registry",
    createSchema: ReusableRegistryCreateSchema.omit({
      simulateDegraded: true,
    }).strict(),
    patchSchema: ReusableRegistryPatchSchema.pick({
      expectedVersion: true,
      cpuQuotaMs: true,
      memoryQuotaMb: true,
    }).strict(),
    create: (args) => {
      try {
        return service.create(args);
      } catch (err) {
        if (isSandboxPolicyViolationError(err))
          throw new HttpError(
            400,
            "INVALID_BUNDLE",
            "Component violates the bundle policy",
          );
        throw err;
      }
    },
    update: (args) => service.update(args),
    remove: (args) => service.softDelete(args),
    view(row) {
      const payload = JSON.parse(row.payloadJson);
      if (
        !payload.degradedFallback &&
        sha256Checksum(payload.bundleSource) !== payload.bundleIntegrityDigest
      )
        throw new HttpError(
          409,
          "BUNDLE_INTEGRITY",
          "Stored component failed integrity verification",
        );
      return { id: row.id, version: row.version, status: row.status, payload };
    },
  });
  return mounted;
}
