import { policyFor } from "../../../../core/live/preview_policy";
import { z } from "zod";
import { websiteBuilderCoreF05StateF05 as table } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import { HttpError, type FeatureModule } from "../module_registry";
import { sha256Checksum, validateDagKahn } from "../runtime_primitives";
import { LiveSandboxedPreviewHotReloadService } from "../../../../core/live/live_sandboxed_preview_hot_reload_service";
import {
  LiveSandboxCreateSchema,
  PolicyRuleNodeSchema,
} from "../../../../core/live/live_sandboxed_preview_hot_reload_schema";
import { PreviewPool } from "../../../../core/live/process_adapter";
const schema = LiveSandboxCreateSchema.omit({ simulateDegraded: true })
  .extend({
    cspPolicy: z.literal("default-src 'self'").default("default-src 'self'"),
    rules: z.array(PolicyRuleNodeSchema.strict()).min(1).max(64),
  })
  .strict()
  .refine(
    ({ rules }) =>
      new Set(rules.map((r) => r.id)).size === rules.length &&
      validateDagKahn(rules).valid,
  );
const version = z
  .object({ expectedVersion: z.number().int().positive() })
  .strict();
export function createF05Module(
  db: ProdDb,
  pool = new PreviewPool(),
): FeatureModule {
  const policy = policyFor(db);
  const state = new DrizzleFeatureStateRepository(db, table);
  const service = new LiveSandboxedPreviewHotReloadService(
    state,
    new DrizzleUsageLedgerRepository(db),
    undefined,
    undefined,
    policy,
  );
  const mounted = featureHttp({
    db,
    table,
    prefix: "/api/v2/website_builder/live-sandboxed-preview-hot-reload",
    createSchema: schema,
    patchSchema: version,
    authorize(_, input) {
      if (
        input.rules.some(
          (r) =>
            r.target !== "hot_reload" ||
            r.effect !== "allow" ||
            r.pattern !== "localhost:" + input.previewPort,
        )
      )
        throw new HttpError(
          403,
          "ORIGIN_DENIED",
          "Only same-origin reloads are allowed",
        );
    },
    create: (args) => service.create(args),
    update: (args) => service.update(args),
    remove: (args) => service.softDelete(args),
  });
  return {
    ...mounted,
    async handle(req) {
      const { tenantId } = req.principal;
      const match = /^\/([\w-]+)\/(start|reload|stop|events)$/.exec(req.path);
      if (req.url.search)
        throw new HttpError(400, "QUERY", "No query parameters");
      if (!match) {
        if (req.method === "PATCH") {
          const row = state.findById(tenantId, req.path.slice(1));
          if (row && !policy.verify(row))
            throw new HttpError(
              403,
              "INVALID_POLICY",
              "Policy could not be verified",
            );
        }
        const result = await mounted.handle(req);
        if (req.method === "DELETE" && result.status === 200)
          pool.stop(sha256Checksum([tenantId, req.path.slice(1)]));
        return result;
      }
      const [, id, mode] = match;
      const key = sha256Checksum([tenantId, id]);
      const row = state.findById(tenantId, id);
      if (!row) throw new HttpError(404, "NOT_FOUND", "No preview");
      if (!policy.verify(row)) {
        pool.stop(key);
        throw new HttpError(
          403,
          "INVALID_POLICY",
          "Policy could not be verified",
        );
      }
      if (mode === "events" && req.method === "GET")
        return {
          status: 200,
          stream: true,
          body: service.streamSse(tenantId, id)!,
        };
      if (req.method !== "POST" || mode === "events")
        throw new HttpError(405, "METHOD", "Unsupported method");
      const stale = () => new HttpError(409, "STALE", "Refresh preview");
      if (mode === "stop") {
        if (version.parse(req.body).expectedVersion !== row.version)
          throw stale();
        db.$client
          .transaction(() =>
            service.update({
              id,
              tenantId,
              actorId: req.principal.actorId,
              input: { expectedVersion: row.version, status: "planned" },
            }),
          )
          .immediate();
        pool.stop(key);
        return { status: 200, body: { stopped: true } };
      }
      const body = version
        .extend({ source: z.string().min(1).max(65536) })
        .parse(req.body);
      const { previewPort, evaluation } = JSON.parse(row.payloadJson);
      if (row.version !== body.expectedVersion || !evaluation.allowed)
        throw stale();
      const url = await pool.send(
        key,
        previewPort,
        mode === "start" ? "start" : "reload",
        body.source,
      );
      try {
        db.$client
          .transaction(() => {
            if (state.findById(tenantId, id)?.version !== row.version)
              throw stale();
            service.update({
              id,
              tenantId,
              actorId: req.principal.actorId,
              input: {
                expectedVersion: row.version,
                status: "verified_running",
                hotReloadHash: sha256Checksum(body.source),
              },
            });
          })
          .immediate();
      } catch (error) {
        pool.stop(key);
        throw error;
      }
      return { status: 200, body: { url, version: row.version + 1 } };
    },
  };
}
