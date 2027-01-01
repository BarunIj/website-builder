import {
  dispatchRelationships,
  subjectPattern,
  type Remote,
} from "../../../../auth/rebac/relationship_dispatch";
import { z } from "zod";
import { websiteBuilderReliabilityIncidentsF09 as table } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleRebacStoreRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import { HttpError, type FeatureModule } from "../module_registry";
import { TenantCircuitBreaker, sha256Checksum } from "../runtime_primitives";
import {
  R22AuthzedRebacTenantIsolationService,
  F09_EVENT_TYPE,
} from "../../../../auth/rebac/r22_authzed_rebac_tenant_isolation_service";
import { DefaultR22RebacAdapter } from "../../../../auth/rebac/r22_authzed_rebac_tenant_isolation_adapter";
import {
  R22RebacCreateSchema,
  RebacTupleSchema,
  type RebacTuple,
} from "../../../../auth/rebac/r22_authzed_rebac_tenant_isolation_schema";

const tuple = RebacTupleSchema.extend({
  subject: z.string().max(256).regex(subjectPattern),
}).strict();
const create = R22RebacCreateSchema.omit({ simulateDegraded: true })
  .extend({ tuples: z.array(tuple).min(1).max(100) })
  .strict();
const check = create
  .omit({ tuples: true })
  .extend({ consistencyToken: z.string().max(512).optional() });
const patch = z
  .object({ expectedVersion: z.number().positive().int() })
  .strict();
const unavailable = () =>
  new HttpError(
    503,
    "OWN19_PROVIDER_UNAVAILABLE",
    "Relationship provider unavailable",
  );

function fromEnvironment(): Remote | undefined {
  const endpoint = process.env.R22_ENDPOINT,
    token = process.env.R22_TOKEN;
  if (!endpoint && !token && process.env.R22_MODE === "local") return;
  if (!endpoint || !token) throw unavailable();
  return { endpoint, token };
}
export function createF09Module(
  db: ProdDb,
  remote: Remote | undefined | null = fromEnvironment(),
  now = Date.now,
): FeatureModule {
  const state = new DrizzleFeatureStateRepository(db, table);
  const store = new DrizzleRebacStoreRepository(db);
  const adapter = new DefaultR22RebacAdapter();
  const deliveryBreaker = new TenantCircuitBreaker(5, 30000, 15000, now);
  const breaker = new TenantCircuitBreaker(5, 30000, 15000, now);
  const service = new R22AuthzedRebacTenantIsolationService(
    state,
    new DrizzleUsageLedgerRepository(db),
    adapter,
    undefined,
    store,
  );
  const cache = new Map<
    string,
    { expires: number; token: string; allowed: boolean }
  >();
  if (remote && new URL(remote.endpoint).protocol !== "https:")
    throw unavailable();
  async function permission(
    tenantId: string,
    actorId: string,
    permission: string,
    id: string,
    write: boolean,
    consistencyToken?: string,
  ) {
    if (!remote) return { allowed: true, token: "local" };
    const key = sha256Checksum([tenantId, actorId, permission, id]);
    const previous = cache.get(key);
    if (!write && previous && previous.expires > now() && !consistencyToken)
      return previous;
    if (breaker.isOpen(tenantId)) throw unavailable();
    try {
      const result = await (remote.send ?? fetch)(
        new URL("/v1/permissions/check", remote.endpoint),
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + remote.token,
          },
          redirect: "error",
          signal: AbortSignal.timeout(5000),
          body: JSON.stringify({
            resource: { objectType: "workspace", objectId: tenantId },
            permission,
            subject: { object: { objectType: "user", objectId: actorId } },
            consistency:
              consistencyToken && !write
                ? { atLeastAsFresh: { token: consistencyToken } }
                : { fullyConsistent: true },
          }),
        },
      );
      if (!result.ok) throw unavailable();
      const response = z
        .object({
          permissionship: z.enum([
            "PERMISSIONSHIP_HAS_PERMISSION",
            "PERMISSIONSHIP_NO_PERMISSION",
          ]),
          checkedAt: z.object({ token: z.string().min(1).max(512) }),
        })
        .parse(await result.json());
      const value = {
        allowed: response.permissionship === "PERMISSIONSHIP_HAS_PERMISSION",
        token: response.checkedAt.token,
        expires: now() + 60000,
      };
      if (!write) {
        if (cache.size >= 1000) cache.clear();
        cache.set(key, value);
      }
      breaker.recordSuccess(tenantId);
      return value;
    } catch {
      breaker.recordFailure(tenantId);
      throw unavailable();
    }
  }
  const base = featureHttp({
    prefix: "/api/v2/website_builder/r22-authzed-rebac-tenant-isolation",
    writeRole: "admin",
    db,
    table,
    createSchema: create,
    patchSchema: patch,
    authorize(principal, input) {
      const keys = new Set(
        input.tuples.map((t) =>
          JSON.stringify([t.subject, t.relation, t.objectType, t.objectId]),
        ),
      );
      if (keys.size !== input.tuples.length)
        throw new HttpError(
          400,
          "DUPLICATE_RELATIONSHIP",
          "Each relationship may occur once",
        );
      if (input.tuples.some((t) => t.objectTenantId !== principal.tenantId))
        throw new HttpError(
          403,
          "TENANT_MISMATCH",
          "Foreign relationship denied",
        );
    },
    create: (args) => {
      const current = store.listTuplesByTenant(args.tenantId);
      if (
        args.input.tuples.some((t) =>
          current.some(
            (r) =>
              r.subject === t.subject &&
              r.relation === t.relation &&
              r.objectId === t.objectId &&
              r.objectType === t.objectType,
          ),
        )
      )
        throw new HttpError(
          409,
          "ALREADY_GRANTED",
          "Relationship already exists",
        );
      const result = service.create(args);
      if (result.degraded) throw unavailable();
      store.enqueueOutbox({
        tenantId: args.tenantId,
        eventType: F09_EVENT_TYPE,
        payload: { operation: "grant", tuples: args.input.tuples },
      });
    },
    update: (args) => service.update(args),
    remove: (args) => {
      const payload = JSON.parse(
        state.findById(args.tenantId, args.id)!.payloadJson,
      );
      const tuples = z.array(tuple).parse(payload.grantedTuples);
      for (const t of tuples)
        store.deleteTuple({ tenantId: args.tenantId, ...t });
      store.enqueueOutbox({
        tenantId: args.tenantId,
        eventType: F09_EVENT_TYPE,
        payload: { operation: "revoke", tuples },
      });
      service.softDelete(args);
    },
    action({ principal, path, method, body }) {
      if (path === "/outbox/replay" && method === "POST") {
        const { limit } = z
          .object({ limit: z.number().int().min(1).max(100) })
          .strict()
          .parse(body);
        return {
          status: 200,
          body: service.replayOutbox({
            tenantId: principal.tenantId,
            actorId: principal.actorId,
            limit,
          }),
        };
      }
    },
  });
  return {
    ...base,
    async handle(request) {
      const {
        method,
        principal: { tenantId, actorId },
        path,
      } = request;
      if (path === "/check" && method === "POST") {
        const { consistencyToken, ...input } = check.parse(request.body);
        const remoteResult = await permission(
          tenantId,
          actorId,
          "view",
          input.checkObjectId,
          false,
          consistencyToken,
        );
        const tuples: RebacTuple[] = store
          .listTuplesByTenant(tenantId)
          .map((t) =>
            RebacTupleSchema.parse({ ...t, objectTenantId: tenantId }),
          );
        const decision = adapter.evaluate({
          callerTenantId: tenantId,
          input: { ...input, tuples },
        });
        return {
          status: 200,
          body: {
            allowed: remoteResult.allowed && decision.allowed,
            zedToken: remote ? remoteResult.token : decision.zedToken,
          },
        };
      }
      const decision = await permission(
        tenantId,
        actorId,
        method === "GET" ? "view" : "manage_permissions",
        tenantId,
        method !== "GET",
      );
      if (!decision.allowed)
        throw new HttpError(
          403,
          "ACCESS_DENIED",
          "Workspace permission denied",
        );
      if (remote && method === "POST" && path === "/outbox/replay") {
        if (request.url.search)
          throw new HttpError(
            400,
            "UNKNOWN_QUERY",
            "Unexpected query parameter",
          );
        const { limit } = z
          .object({ limit: z.number().int().min(1).max(100) })
          .strict()
          .parse(request.body);
        if (deliveryBreaker.isOpen(tenantId)) throw unavailable();
        try {
          const body = await dispatchRelationships(
            db,
            remote,
            tenantId,
            limit,
            now,
          );
          deliveryBreaker.recordSuccess(tenantId);
          cache.clear();
          return { status: 200, body };
        } catch {
          deliveryBreaker.recordFailure(tenantId);
          throw unavailable();
        }
      }
      const result = await base.handle(request);
      if (method !== "GET") cache.clear();
      return result;
    },
  };
}
