import { and, eq, gte, lt } from "drizzle-orm";
import { z } from "zod";
import {
  DrizzleFeatureStateRepository,
  OptimisticLockError,
  type ProdDb,
  type FeatureStateTable,
  type FeatureStateRow,
} from "./db_repositories";
import {
  HttpError,
  type FeatureModule,
  type FeatureRequest,
  type FeatureResponse,
} from "./module_registry";
import { sha256Checksum } from "./runtime_primitives";
import type { VerifiedPrincipal, ProdRole } from "../auth/prod_auth_guard";

export interface Actor {
  tenantId: string;
  actorId: string;
}
interface Operations<C, P> {
  prefix: string;
  db: ProdDb;
  table: FeatureStateTable;
  createSchema: z.ZodType<C>;
  patchSchema: z.ZodType<P>;
  writeRole?: ProdRole;
  create(args: Actor & { input: C; idempotencyKey: string }): unknown;
  update(args: Actor & { input: P; id: string }): unknown;
  remove(args: Actor & { id: string; expectedVersion: number }): unknown;
  authorize?(principal: VerifiedPrincipal, input: C): void;
  view?(row: FeatureStateRow): unknown;
  action?(request: FeatureRequest): FeatureResponse | undefined;
}
const key = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9._:-]{1,128}$/);
const version = z.number().int().positive().safe();

export function admin(principal: VerifiedPrincipal) {
  if (!principal.roles.some((r) => r === "owner" || r === "admin"))
    throw new HttpError(403, "FORBIDDEN", "Administrator access required");
}
export function featureHttp<C, P extends { expectedVersion: number }>(
  ops: Operations<C, P>,
): FeatureModule {
  const { db, table } = ops;
  const repo = new DrizzleFeatureStateRepository(db, table);
  const view =
    ops.view ??
    ((row: FeatureStateRow) => ({
      id: row.id,
      version: row.version,
      status: row.status,
      updatedAt: row.updatedAt,
      auditChecksum: row.auditChecksum,
      payload: JSON.parse(row.payloadJson),
    }));
  const conflict = () =>
    new HttpError(409, "VERSION_CONFLICT", "Refresh the current version");
  return {
    prefixes: [ops.prefix],
    role(method) {
      return method === "GET" ? "viewer" : (ops.writeRole ?? "editor");
    },
    handle(request) {
      const { principal, method, path, headers, url, body } = request;
      const { tenantId, actorId } = principal;
      if (url.search)
        throw new HttpError(400, "UNKNOWN_QUERY", "Unexpected query parameter");
      const run = (): FeatureResponse => {
        if (!path && method === "GET")
          return {
            status: 200,
            body: { items: repo.listByTenant(tenantId).map(view) },
          };
        if (!path && method === "POST") {
          const input = ops.createSchema.parse(body);
          ops.authorize?.(principal, input);
          // Keep the request fingerprint across updates and tombstones. The compound
          // tenant/key index bounds the lookup without storing credentials or raw bodies.
          const prefix =
            sha256Checksum([actorId, key.parse(headers["idempotency-key"])]) +
            ":";
          const idempotencyKey = prefix + sha256Checksum(input);
          const prior = db
            .select()
            .from(table)
            .where(
              and(
                eq(table.tenantId, tenantId),
                gte(table.idempotencyKey, prefix),
                lt(table.idempotencyKey, prefix + "g"),
              ),
            )
            .limit(1)
            .get();
          if (prior) {
            if (prior.idempotencyKey !== idempotencyKey)
              throw new HttpError(
                422,
                "REPLAY_CHANGED",
                "Use a new key for changed input",
              );
            if (prior.deletedAt !== null) throw conflict();
            return {
              status: 200,
              body: { record: view(prior), deduplicated: true },
            };
          }
          ops.create({ tenantId, actorId, input, idempotencyKey });
          const row = repo.findByIdempotencyKey(tenantId, idempotencyKey);
          if (!row) throw new Error("Missing write receipt");
          return {
            status: 201,
            body: {
              record: view(row),
              deduplicated: false,
              degraded: row.status === "degraded_fallback",
            },
          };
        }
        const action = ops.action?.(request);
        if (action) return action;
        const match = /^\/([\w-]{1,128})$/.exec(path);
        if (!match) throw new HttpError(404, "NOT_FOUND", "Unknown operation");
        const id = match[1];
        const row = repo.findById(tenantId, id);
        if (!row) {
          const owner = repo.findOwnerTenantById(id);
          if (owner && owner !== tenantId)
            throw new HttpError(403, "TENANT_MISMATCH", "Access denied");
          throw new HttpError(404, "NOT_FOUND", "Record unavailable");
        }
        if (method === "GET")
          return { status: 200, body: { record: view(row) } };
        if (method === "PATCH") {
          const input = ops.patchSchema.parse(body);
          if (version.parse(input.expectedVersion) !== row.version)
            throw conflict();
          ops.update({ tenantId, actorId, id, input });
          const updated = repo.findById(tenantId, id);
          if (!updated || updated.version !== row.version + 1) throw conflict();
          return { status: 200, body: { record: view(updated) } };
        }
        if (method === "DELETE") {
          const tag = z
            .string()
            .regex(/^"[1-9][0-9]*"$/)
            .parse(headers["if-match"]);
          const expectedVersion = version.parse(Number(tag.slice(1, -1)));
          if (expectedVersion !== row.version) throw conflict();
          ops.remove({ tenantId, actorId, id, expectedVersion });
          if (repo.findById(tenantId, id)) throw conflict();
          return { status: 200, body: { deleted: true } };
        }
        throw new HttpError(405, "METHOD", "Unsupported operation");
      };
      try {
        return method === "GET"
          ? run()
          : db.$client.transaction(run).immediate();
      } catch (err) {
        if (err instanceof OptimisticLockError) throw conflict();
        throw err;
      }
    },
  };
}
