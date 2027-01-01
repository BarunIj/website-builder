import { websiteBuilderSearchSyncCheckpointsF14 as table } from "../../../db/prod_schema";
import {
  SearchOwnershipError,
  DrizzleSearchDocumentRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import { HttpError, type FeatureModule } from "../module_registry";
import { R24HybridLexicalVectorSearchService } from "../../../../search/meili/r24_hybrid_lexical_vector_search_adapter_service";
import {
  HybridSearchCreateSchema,
  HybridSearchPatchSchema,
} from "../../../../search/meili/r24_hybrid_lexical_vector_search_adapter_schema";
import { HybridSearchQuerySchema } from "../../../../search/meili/r24_hybrid_lexical_vector_search_adapter_schema";

import { sha256Checksum } from "../runtime_primitives";
export function createF14Module(db: ProdDb): FeatureModule {
  const docs = new DrizzleSearchDocumentRepository(db);
  const state = new DrizzleFeatureStateRepository(db, table);
  function owned(tenantId: string, id: string, actorId: string) {
    const record = state.findById(tenantId, id);
    if (!record || JSON.parse(record.payloadJson).owner !== actorId)
      throw new HttpError(
        403,
        "FORBIDDEN",
        "Only the indexing principal can change this batch",
      );
    return record;
  }
  const service = new R24HybridLexicalVectorSearchService(
    state,
    new DrizzleUsageLedgerRepository(db),
    { searchDocs: docs },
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
    create(args) {
      try {
        const result = service.create(args);
        if (result.degraded)
          throw new HttpError(
            503,
            "INDEX_UNAVAILABLE",
            "Index write was rolled back",
          );
        return result;
      } catch (e) {
        if (e instanceof SearchOwnershipError)
          throw new HttpError(403, "FORBIDDEN", "Document cannot be replaced");
        throw e;
      }
    },
    // A checkpoint is a receipt, not a durable copy of a past search result.
    view(row) {
      return {
        id: row.id,
        version: row.version,
        status: row.status,
        payload: { indexedCount: JSON.parse(row.payloadJson).indexedCount },
      };
    },
    update(args) {
      owned(args.tenantId, args.id, args.actorId);
      return service.update(args);
    },
    remove(args) {
      const row = owned(args.tenantId, args.id, args.actorId);
      docs.retireBatch(
        args.tenantId,
        args.actorId,
        sha256Checksum(row.idempotencyKey),
      );
      return service.softDelete(args);
    },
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
