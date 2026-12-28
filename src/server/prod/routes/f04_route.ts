import { z } from "zod";
import { websiteBuilderCoreF04StateF04 as table } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  type ProdDb,
} from "../db_repositories";
import { featureHttp, admin } from "../feature_http";
import { HttpError, type FeatureModule } from "../module_registry";
import { OneClickPostgresSupabaseAuthWiringService } from "../../../../core/one-click/one_click_postgres_supabase_auth_wiring_service";
import { OneClickWiringCreateSchema } from "../../../../core/one-click/one_click_postgres_supabase_auth_wiring_schema";
import {
  provision,
  identifier,
} from "../../../../core/one-click/postgres_adapter";
const create = OneClickWiringCreateSchema.omit({
  simulateDegraded: true,
  webhookUrl: true,
})
  .extend({
    enableRls: z.literal(true),
    tables: z
      .array(z.string().regex(identifier))
      .min(1)
      .max(50)
      .refine((v) => new Set(v).size === v.length),
  })
  .strict();
const patch = z
  .object({ expectedVersion: z.number().int().positive() })
  .strict();
export function createF04Module(
  db: ProdDb,
  config = {
    encryptionKey: process.env.WEBSITE_BUILDER_AUTH_SECRET,
    url: process.env.WIRING_DATABASE_URL,
    expires: Number(process.env.WIRING_GRANT_UNTIL),
  },
): FeatureModule {
  const state = new DrizzleFeatureStateRepository(db, table);
  const service = new OneClickPostgresSupabaseAuthWiringService(
    state,
    new DrizzleUsageLedgerRepository(db),
    config,
  );
  const mod = featureHttp({
    db,
    table,
    createSchema: create,
    patchSchema: patch,
    writeRole: "admin",
    prefix: "/api/v2/website_builder/one-click-postgres-supabase-auth-wiring",
    create: (args) => service.create(args),
    update: (args) => service.update({ ...args, patch: args.input }),
    remove: (args) => service.softDelete(args),
    view(row) {
      const { authScaffold, projectName, provider, tables, planChecksum } =
        JSON.parse(row.payloadJson);
      return {
        id: row.id,
        version: row.version,
        status: row.status,
        payload: { authScaffold, projectName, provider, tables, planChecksum },
      };
    },
    action(req) {
      const match = /^\/([\w-]+)\/events$/.exec(req.path);
      if (req.method === "GET" && match) {
        const body = service.streamSse({ ...req.principal, id: match[1] });
        if (!body) throw new HttpError(404, "NOT_FOUND", "No such plan");
        return { status: 200, body, stream: true };
      }
    },
  });
  return {
    ...mod,
    async handle(req) {
      const match = /^\/([\w-]+)\/provision$/.exec(req.path);
      if (req.method !== "POST" || !match) return mod.handle(req);
      admin(req.principal);
      if (req.url.search) throw new HttpError(400, "QUERY", "Unexpected query");
      const { tenantId, actorId } = req.principal,
        id = match[1];
      const { expectedVersion } = patch.parse(req.body);
      const current = state.findById(tenantId, id);
      if (!current) throw new HttpError(404, "NOT_FOUND", "No such plan");
      const conflict = () => new HttpError(409, "VERSION", "Refresh the plan");
      if (current.version !== expectedVersion || current.status !== "planned")
        throw conflict();
      if (
        !config.url ||
        !Number.isFinite(config.expires) ||
        config.expires <= Date.now()
      )
        throw new HttpError(403, "EXPIRED", "Provisioning grant unavailable");
      try {
        const receipt = await provision(
          config.url,
          tenantId,
          id,
          JSON.parse(current.payloadJson),
          config.expires,
        );
        db.$client
          .transaction(() => {
            if (
              !service.update({
                tenantId,
                actorId,
                id,
                patch: { expectedVersion, status: "wired" },
              })
            )
              throw conflict();
          })
          .immediate();
        return { status: 200, body: receipt };
      } catch (err) {
        if (err instanceof OptimisticLockError || err instanceof HttpError)
          throw conflict();
        throw new HttpError(
          503,
          "PROVISION_FAILED",
          "Check the isolated database and retry this plan",
        );
      }
    },
  };
}
