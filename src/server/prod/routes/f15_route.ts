import { z } from "zod";
import { websiteBuilderCiQualitySnapshotsF15 } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  type ProdDb,
} from "../db_repositories";
import {
  HttpError,
  type FeatureModule,
  type FeatureResponse,
} from "../module_registry";
import { TenantCircuitBreaker } from "../runtime_primitives";
import {
  AutomatedContractLoadRegressionCiSuiteService,
  ReplayConflict,
} from "../../../../tests/ci-suite/automated_contract_load_regression_ci_suite_service";
import {
  CiSuiteCreateSchema,
  CiSuitePatchSchema,
  SchemaDriftCheckSchema,
} from "../../../../tests/ci-suite/automated_contract_load_regression_ci_suite_schema";

export const F15_PATH =
  "/api/v2/website_builder/automated-contract-load-regression-ci-suite";
const idempotency = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const limitSchema = z.coerce.number().int().min(1).max(100);
const notFound = () => new HttpError(404, "NOT_FOUND", "Report not found");

export function createF15Module(db: ProdDb): FeatureModule {
  const breaker = new TenantCircuitBreaker();
  const service = new AutomatedContractLoadRegressionCiSuiteService(
    new DrizzleFeatureStateRepository(db, websiteBuilderCiQualitySnapshotsF15),
    new DrizzleUsageLedgerRepository(db),
    breaker,
  );
  return {
    prefixes: [F15_PATH, "/api/v2/website_builder/f15"],
    role(method) {
      return method === "GET"
        ? "viewer"
        : method === "DELETE"
          ? "admin"
          : "editor";
    },
    handle({ method, principal, body, path, headers, url }) {
      const { tenantId, actorId } = principal;
      const who = { tenantId, actorId };
      // Claim the SQLite writer before reading idempotency or version state.
      // A failed usage insert must roll back the report mutation too.
      const execute = (): FeatureResponse => {
        if (method === "GET" && (path === "" || path === "/events")) {
          const limit = limitSchema.parse(url.searchParams.get("limit") ?? 50);
          if (path === "/events")
            return {
              status: 200,
              body: service.streamSse(tenantId, limit),
              stream: true,
            };
          return {
            status: 200,
            body: { items: service.list(tenantId, limit) },
          };
        }
        if (method === "POST" && path === "/schema-drift") {
          const input = SchemaDriftCheckSchema.parse(body);
          return {
            status: 200,
            body: service.checkSchemaDrift({ ...who, input }),
          };
        }
        if (method === "POST" && path === "") {
          const idempotencyKey = idempotency.parse(headers["idempotency-key"]);
          const input = CiSuiteCreateSchema.parse(body);
          const result = service.create({ ...who, idempotencyKey, input });
          const degraded = result.row.status === "degraded_fallback";
          return {
            status: result.deduplicated ? 200 : degraded ? 202 : 201,
            body: {
              record: result.row,
              evaluation: result.payload,
              degraded,
              deduplicated: result.deduplicated,
              cloudEvent: result.deduplicated ? undefined : result.cloudEvent,
            },
          };
        }
        if (!/^\/[a-f0-9-]{36}$/.test(path)) throw notFound();
        const id = z.uuid().parse(path.slice(1));
        const owner = service.findOwnerTenantById(id);
        if (!owner) throw notFound();
        if (owner !== tenantId)
          throw new HttpError(403, "TENANT_MISMATCH", "Access denied");
        if (method === "GET")
          return {
            status: 200,
            body: { record: service.getById(tenantId, id) },
          };
        if (method === "PATCH") {
          const input = CiSuitePatchSchema.parse(body);
          const record = service.update({ ...who, id, input });
          if (!record) throw notFound();
          return { status: 200, body: { record } };
        }
        if (method === "DELETE") {
          const current = service.getById(tenantId, id);
          if (!current) throw notFound();
          if (!headers["if-match"])
            throw new HttpError(
              428,
              "VERSION_REQUIRED",
              "Specify the quoted version in If-Match",
            );
          if (headers["if-match"] !== '"' + current.version + '"')
            throw new OptimisticLockError(-1, current.version);
          if (!service.softDelete({ ...who, id })) throw notFound();
          return { status: 200, body: { deleted: true } };
        }
        throw new HttpError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      };
      try {
        if (method === "GET") return execute();
        return db.$client.transaction(execute).immediate();
      } catch (err) {
        if (err instanceof OptimisticLockError)
          throw new HttpError(
            409,
            "VERSION_CONFLICT",
            "Refresh the report before retrying",
          );
        if (err instanceof ReplayConflict)
          throw new HttpError(err.status, "REPLAY_CONFLICT", err.message);
        if (err instanceof HttpError || err instanceof z.ZodError) throw err;
        breaker.recordFailure(tenantId);
        throw new HttpError(
          503,
          "STORE_UNAVAILABLE",
          "Report storage unavailable",
        );
      }
    },
  };
}
