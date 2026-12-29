import { z } from "zod";
import { websiteBuilderCoreF01StateF01 as table } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import { HttpError, type FeatureModule } from "../module_registry";
import { sha256Checksum, validateDagKahn } from "../runtime_primitives";
import { LocalFirstFullStackAiAppCodegenService } from "../../../../core/local-first/local_first_full_stack_ai_app_codegen_service";
import { LocalFirstCodegenCreateSchema } from "../../../../core/local-first/local_first_full_stack_ai_app_codegen_schema";
import {
  sourceFile,
  publish,
  validTarget,
  localSource,
} from "../../../../core/local-first/workspace_adapter";
const plan = LocalFirstCodegenCreateSchema.omit({ simulateDegraded: true })
  .extend({ designTokensVersion: z.literal("dtcg.v1").default("dtcg.v1") })
  .strict()
  .refine(({ tasks }) => {
    const paths = tasks.map((t) => t.targetPath.toLowerCase());
    if (
      new Set(tasks.map((t) => t.id)).size !== tasks.length ||
      new Set(paths).size !== paths.length ||
      !validateDagKahn(tasks).valid
    )
      return false;
    try {
      for (const t of tasks) {
        if (
          !validTarget(t.targetPath) ||
          paths.some((p) => p.startsWith(t.targetPath.toLowerCase() + "/")) ||
          t.dependsOn.length > 64
        )
          return false;
        if (t.source) sourceFile(t.targetPath, t.source);
      }
      return true;
    } catch {
      return false;
    }
  });
const version = z
  .object({ expectedVersion: z.number().int().positive() })
  .strict();
export function createF01Module(
  db: ProdDb,
  root = process.env.CODEGEN_WORKSPACES,
  model = process.env.CODEGEN_MODEL,
  send: typeof fetch = fetch,
): FeatureModule {
  const service = new LocalFirstFullStackAiAppCodegenService(
    new DrizzleFeatureStateRepository(db, table),
    new DrizzleUsageLedgerRepository(db),
  );
  const mod = featureHttp({
    db,
    table,
    prefix: "/api/v2/website_builder/local-first-full-stack-ai-app-codegen",
    createSchema: plan,
    patchSchema: version,
    create: (args) => service.create(args),
    update: (args) =>
      service.update({
        ...args,
        input: { ...args.input, status: "checkpointed" },
      }),
    remove: (args) => service.softDelete(args),
    action(req) {
      const match = /^\/([\w-]+)\/(restore|events)$/.exec(req.path);
      if (!match) return;
      const [, id, action] = match,
        { tenantId } = req.principal;
      const row = service.getById(tenantId, id);
      if (!row) throw new HttpError(404, "NOT_FOUND", "Checkpoint unavailable");
      if (action === "events" && req.method === "GET")
        return {
          status: 200,
          stream: true,
          body: service.streamSse(tenantId, id)!,
        };
      if (action !== "restore" || req.method !== "POST")
        throw new HttpError(405, "METHOD", "Unsupported method");
      if (version.parse(req.body).expectedVersion !== row.version)
        throw new HttpError(409, "STALE", "Refresh the workspace");
      if (!root)
        throw new HttpError(503, "NO_ROOT", "Configure a private workspace");
      const { artifact, designTokensVersion } = JSON.parse(row.payloadJson);
      if (
        !artifact ||
        artifact.pipelineDigest !==
          sha256Checksum({
            order: artifact.executionOrder,
            generatedFiles: artifact.generatedFiles,
            tokens: designTokensVersion,
          })
      )
        throw new HttpError(
          409,
          "CHECKPOINT_MISMATCH",
          "Checkpoint manifest has changed",
        );
      return {
        status: 200,
        body: publish(root, tenantId, id, artifact.generatedFiles),
      };
    },
  });
  return {
    ...mod,
    async handle(req) {
      if (req.path !== "/draft" || req.method !== "POST")
        return mod.handle(req);
      if (req.url.search) throw new HttpError(400, "QUERY", "Unexpected query");
      const input = plan.parse(req.body);
      const fallback = () => ({
        status: 200,
        body: {
          degraded: true,
          draft: {
            ...input,
            tasks: input.tasks.map((task) => ({
              ...task,
              source: task.source ?? localSource(input, task.targetPath),
            })),
          },
        },
      });
      if (!model) return fallback();
      try {
        const result = await send("http://127.0.0.1:11434/api/generate", {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model,
            format: "json",
            stream: false,
            prompt:
              "Return a JSON object mapping each targetPath to complete source text. Do not add paths. " +
              JSON.stringify(input),
            options: { num_predict: 8192 },
          }),
          signal: AbortSignal.timeout(30000),
        });
        if (!result.ok) throw Error("Provider unavailable");
        const sources = z
          .record(z.string(), z.string().min(1).max(65536))
          .parse(JSON.parse((await result.json()).response));
        if (
          Object.keys(sources).length !== input.tasks.length ||
          !input.tasks.every((t) => Object.hasOwn(sources, t.targetPath))
        )
          throw Error("Unexpected paths");
        const draft = plan.parse({
          ...input,
          tasks: input.tasks.map((t) => ({
            ...t,
            source: sources[t.targetPath],
          })),
        });
        return { status: 200, body: { draft, degraded: false } };
      } catch {
        return fallback();
      }
    },
  };
}
