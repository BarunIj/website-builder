import { websiteBuilderCoreF02StateF02 as table } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import { HttpError, type FeatureModule } from "../module_registry";
import { R38MultiModelCodingRouterDiffsService } from "../../../../core/r38/r38_multi_model_coding_router_diffs_service";
import {
  R38RouterCreateSchema,
  R38RouterPatchSchema,
} from "../../../../core/r38/r38_multi_model_coding_router_diffs_schema";

import { z } from "zod";
import { createF10Module } from "./f10_route";
import { sha256Checksum } from "../runtime_primitives";
export function createF02Module(
  db: ProdDb,
  router = createF10Module(db),
): FeatureModule {
  const service = new R38MultiModelCodingRouterDiffsService(
    new DrizzleFeatureStateRepository(db, table),
    new DrizzleUsageLedgerRepository(db),
  );
  const mounted = featureHttp({
    db,
    table,
    prefix: "/api/v2/website_builder/r38-multi-model-coding-router-diffs",
    createSchema: R38RouterCreateSchema.omit({
      simulateDegraded: true,
    }).strict(),
    patchSchema: R38RouterPatchSchema.pick({
      expectedVersion: true,
      notes: true,
    }).strict(),
    create: (args) => service.create(args),
    update: (args) => service.update(args),
    remove: (args) => service.softDelete(args),
    view(row) {
      return {
        id: row.id,
        version: row.version,
        status: row.status === "routed" ? "diff_ready" : row.status,
        payload: JSON.parse(row.payloadJson),
      };
    },
  });
  return {
    ...mounted,
    async handle(request) {
      if (request.method !== "POST" || request.path !== "/generate")
        return mounted.handle(request);
      const key = z
        .string()
        .regex(/^[A-Za-z0-9._:-]{1,128}$/)
        .parse(request.headers["idempotency-key"]);
      const input = R38RouterCreateSchema.omit({ simulateDegraded: true })
        .extend({
          files: z
            .array(
              z
                .object({
                  path: z.string().min(1).max(512),
                  originalContent: z.string().max(18000),
                  patchedContent: z.string().optional(),
                })
                .strict(),
            )
            .length(1),
        })
        .strict()
        .parse(request.body);
      const { path, originalContent } = input.files[0];
      const prompt = JSON.stringify({
        instruction: input.prompt,
        path,
        originalContent,
      });
      if (Buffer.byteLength(prompt) > 24000)
        throw new HttpError(413, "INPUT_LIMIT", "Use a smaller file");
      const controller = new AbortController();
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(12000),
        ...(request.signal ? [request.signal] : []),
      ]);
      const upstream = await router.handle({
        ...request,
        signal,
        path: "/stream",
        headers: {
          ...request.headers,
          "idempotency-key": sha256Checksum(["f02", key]),
        },
        body: {
          model: input.targetModel,
          taskType: "refactor",
          dlpMode: "block",
          maxCostUsd: 2,
          maxLatencyMs: 10000,
          messages: [
            {
              role: "system",
              content:
                "Return a single JSON object containing only patchedContent, the entire updated source as a string. No Markdown.",
            },
            { role: "user", content: prompt },
          ],
        },
      });
      if (!upstream.stream || typeof upstream.body === "string")
        throw new HttpError(502, "INVALID_PROVIDER", "Expected a model stream");
      const frames = upstream.body;
      async function* progress() {
        let output = "",
          complete = false;
        try {
          for await (const frame of frames) {
            signal.throwIfAborted();
            const data = frame.slice(5).trim();
            if (data === "[DONE]") {
              complete = true;
              break;
            }
            const parsed = JSON.parse(data);
            if (parsed.model !== input.targetModel)
              throw Error("Unrequested model");
            output += z.string().parse(parsed.choices[0].delta.content);
            if (Buffer.byteLength(output) > 65536) throw Error("Size limit");
            yield (
              "event: progress\ndata: " +
                JSON.stringify({ bytes: Buffer.byteLength(output) }) +
                "\n\n"
            );
          }
          if (!complete) throw Error("Incomplete stream");
          const { patchedContent } = z
            .object({ patchedContent: z.string() })
            .strict()
            .parse(JSON.parse(output));
          signal.throwIfAborted();
          const stored = await mounted.handle({
            ...request,
            path: "",
            body: {
              ...input,
              files: [{ path, originalContent, patchedContent }],
            },
          });
          yield (
            "event: diff\ndata: " +
              JSON.stringify(stored.body) +
              "\n\ndata: [DONE]\n\n"
          );
        } catch {
          if (!signal.aborted)
            yield 'event: error\ndata: {"code":"GENERATION_INCOMPLETE"}\n\n';
        } finally {
          controller.abort();
        }
      }
      return { status: 200, stream: true, body: progress() };
    },
  };
}
