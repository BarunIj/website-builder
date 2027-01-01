import { websiteBuilderSearchSyncCheckpointsF14 as table } from "../../../db/prod_schema";
import {
  DrizzleSearchDocumentRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import type { FeatureModule } from "../module_registry";
import { R24HybridLexicalVectorSearchService } from "../../../../search/meili/r24_hybrid_lexical_vector_search_adapter_service";
import {
  HybridSearchCreateSchema,
  HybridSearchPatchSchema,
} from "../../../../search/meili/r24_hybrid_lexical_vector_search_adapter_schema";
import { HybridSearchQuerySchema } from "../../../../search/meili/r24_hybrid_lexical_vector_search_adapter_schema";

// Only administrators may access the tenant index. Only index documents authorized for all administrators. Deleting a query checkpoint does not remove indexed documents.
export function createF14Module(db: ProdDb): FeatureModule {
  const service = new R24HybridLexicalVectorSearchService(
    new DrizzleFeatureStateRepository(db, table),
    new DrizzleUsageLedgerRepository(db),
    { searchDocs: new DrizzleSearchDocumentRepository(db) },
  );
  const mounted = featureHttp({
    db,
    table,
    prefix: "/api/v2/website_builder/r24-hybrid-lexical-vector-search-adapter",
    createSchema: HybridSearchCreateSchema.omit({
      simulateDegraded: true,
    }).strict(),
    patchSchema: HybridSearchPatchSchema.pick({
      expectedVersion: true,
    }).strict(),
    create: (args) => service.create(args),
    update: (args) => service.update(args),
    remove: (args) => service.softDelete(args),
    action({ method, path, principal, body }) {
      if (method !== "POST" || path !== "/search") return;
      const input = HybridSearchQuerySchema.strict().parse(body);
      return {
        status: 200,
        body: service.search({
          tenantId: principal.tenantId,
          actorId: principal.actorId,
          input,
        }),
      };
    },
  });
  return { ...mounted, role: () => "admin" as const };
}
