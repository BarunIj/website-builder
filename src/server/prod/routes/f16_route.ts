import { z } from "zod";
import { websiteBuilderApiKeyGrantsF16 as table } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp, admin } from "../feature_http";
import { HttpError } from "../module_registry";
import { FrozenOpenApiGrpcSdkService } from "../../../../sdk/v1/frozen_v1_0_openapi_grpc_typed_client_sdks_service";
import {
  SdkContractCreateSchema,
  SdkContractPatchSchema,
} from "../../../../sdk/v1/frozen_v1_0_openapi_grpc_typed_client_sdks_schema";
import { SdkScopeGrantError } from "../../../../sdk/v1/frozen_v1_0_openapi_grpc_typed_client_sdks_adapter";

const definition = SdkContractCreateSchema.omit({ simulateDegraded: true })
  .extend({
    contractVersion: z
      .string()
      .regex(/^v1\.0\.(?:0|[1-9]\d{0,8})$/)
      .default("v1.0.0"),
    targetLanguages: z
      .array(z.enum(["typescript", "grpc_proto3"]))
      .min(1)
      .max(2),
    freezeContract: z.literal(true),
  })
  .strict()
  .refine((input) => {
    const operations = new Set<string>(),
      paths = new Set<string>();
    return input.endpoints.every((ep) => {
      const op = ep.operationId.toLowerCase().replace(/_/g, "");
      const key = ep.method + " " + ep.path;
      if (
        !op ||
        ["constructor", "baseurl", "apikey", "then"].includes(op) ||
        operations.has(op) ||
        paths.has(key)
      )
        return false;
      operations.add(op);
      paths.add(key);
      return (
        /^\/api\/v1\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(ep.path) &&
        ep.path.length <= 512 &&
        ep.requiredScopes.length > 0 &&
        ep.requiredScopes.every((v) => /^[A-Za-z0-9:._-]{2,100}$/.test(v)) &&
        (ep.method !== "GET" || !Object.keys(ep.requestFields).length) &&
        [ep.requestFields, ep.responseFields].every(
          (fields) =>
            Object.keys(fields).length <= 64 &&
            Object.keys(fields).every(
              (name) =>
                /^[a-zA-Z][a-zA-Z0-9_]{0,62}$/.test(name) &&
                name !== "constructor",
            ),
        )
      );
    });
  });
export function createF16Module(db: ProdDb) {
  const service = new FrozenOpenApiGrpcSdkService(
    new DrizzleFeatureStateRepository(db, table),
    new DrizzleUsageLedgerRepository(db),
  );
  return featureHttp({
    db,
    table,
    prefix:
      "/api/v2/website_builder/frozen-v1-0-openapi-grpc-typed-client-sdks",
    createSchema: definition,
    patchSchema: SdkContractPatchSchema.pick({
      expectedVersion: true,
    }).strict(),
    authorize: admin,
    create(args) {
      try {
        const result = service.create(args);
        if (result.degraded)
          throw new HttpError(
            503,
            "SDK_UNAVAILABLE",
            "Contract generation unavailable",
          );
        return result;
      } catch (err) {
        if (err instanceof SdkScopeGrantError)
          throw new HttpError(403, "SDK_DENIED", "Missing contract scope");
        throw err;
      }
    },
    update: (args) => service.update(args),
    remove: (args) => service.softDelete(args),
  });
}
