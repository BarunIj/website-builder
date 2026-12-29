import { z } from "zod";
import { websiteBuilderAiRoutingTracesF10 as table } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import { HttpError, type FeatureModule } from "../module_registry";
import { R38UnifiedAiRouterDlpGuardrailsService } from "../../../../ai/router/r38_unified_ai_router_dlp_guardrails_service";
import {
  AI_ROUTER_MODEL_CATALOG,
  DefaultR38AiRouterDlpAdapter,
  scanAndSanitizePrompt,
  selectParetoOptimalModel,
} from "../../../../ai/router/r38_unified_ai_router_dlp_guardrails_adapter";
import { R38AiRouterDlpCreateSchema } from "../../../../ai/router/r38_unified_ai_router_dlp_guardrails_schema";
const schema = R38AiRouterDlpCreateSchema.refine(
  (x) =>
    x.simulateDegraded === undefined &&
    !(x.prompt && x.messages) &&
    (x.model === "auto" ||
      AI_ROUTER_MODEL_CATALOG.some((m) => m.id === x.model)),
);
const deny = (message: string) => new HttpError(403, "POLICY_DENIED", message);
export function createF10Module(
  db: ProdDb,
  config = {
    endpoint: process.env.R38_ENDPOINT,
    key: process.env.R38_TOKEN,
    providers: process.env.R38_PROVIDERS?.split(",").map((x) => x.trim()) ?? [],
  },
  send: typeof fetch = fetch,
): FeatureModule {
  const repo = new DrizzleFeatureStateRepository(db, table);
  const ledger = new DrizzleUsageLedgerRepository(db);
  const adapter = new DefaultR38AiRouterDlpAdapter();
  function eligible(input: z.infer<typeof schema>) {
    const bytes = Buffer.byteLength(
      input.prompt ?? JSON.stringify(input.messages),
    );
    return AI_ROUTER_MODEL_CATALOG.filter(
      (m) =>
        config.providers.includes(m.provider) &&
        (input.model === "auto" || m.id === input.model) &&
        m.p95LatencyMs <= input.maxLatencyMs &&
        (m.costPer1kUsd * (bytes + 512)) / 1000 <= input.maxCostUsd,
    );
  }
  const service = new R38UnifiedAiRouterDlpGuardrailsService(repo, ledger, {
    route(input) {
      const parsed = schema.parse(input);
      const scanned = adapter.route(parsed);
      if (scanned.blocked) return scanned;
      const routing = selectParetoOptimalModel({
        ...parsed,
        catalog: eligible(parsed),
      });
      return {
        ...scanned,
        routing,
        responsePreview: null,
        usage: {
          prompt_tokens: scanned.usage.prompt_tokens,
          completion_tokens: 0,
          total_tokens: scanned.usage.prompt_tokens,
        },
      };
    },
  });
  const mounted = featureHttp({
    db,
    table,
    prefix: "/api/v2/website_builder/r38-unified-ai-router-dlp-guardrails",
    createSchema: schema,
    patchSchema: z
      .object({ expectedVersion: z.number().int().positive() })
      .strict(),
    authorize(_, input) {
      const contents = input.messages?.map((m) => m.content) ?? [input.prompt!];
      // A credential can span turns even when no individual message matches.
      if (
        contents.length > 1 &&
        [contents.join(""), contents.map((x) => x.trim()).join("")].some(
          (v) => scanAndSanitizePrompt(v, "block").blocked,
        )
      )
        throw deny("Sensitive conversation");
      if (!eligible(input).length)
        throw deny("No permitted model meets this budget");
    },
    create: (params) => service.create(params),
    update: (params) => service.update(params),
    remove: (params) => service.softDelete(params),
    view: (row) => {
      const { blocked, findings, dlpAction, routing, usage } = JSON.parse(
        row.payloadJson,
      );
      return {
        id: row.id,
        version: row.version,
        status: row.status,
        payload: { blocked, findings, dlpAction, routing, usage },
      };
    },
  });
  return {
    ...mounted,
    async handle(request) {
      if (request.path !== "/stream" || request.method !== "POST")
        return mounted.handle(request);
      const { endpoint, key } = config;
      if (!endpoint || !key)
        throw new HttpError(503, "NO_PROVIDER", "R38 is not configured");
      const url = new URL(endpoint);
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw deny("Check server endpoint");
      const input = schema.parse(request.body);
      const result = await mounted.handle({ ...request, path: "" });
      if (result.status !== 201)
        throw new HttpError(
          409,
          "STREAM_REPLAY",
          "This submission has already been processed",
        );
      const { actorId, tenantId } = request.principal;
      const { record } = result.body as { record: { id: string } };
      const trace = JSON.parse(repo.findById(tenantId, record.id)!.payloadJson);
      if (trace.blocked || !trace.routing) throw deny("Blocked by DLP policy");
      const started = Date.now();
      const timeout = AbortSignal.timeout(input.maxLatencyMs);
      const signal = request.signal
        ? AbortSignal.any([request.signal, timeout])
        : timeout;
      const chain: string[] = [
        trace.routing.selectedModel,
        ...trace.routing.fallbackChain,
      ];
      for (const model of new Set(chain)) {
        if (!eligible(input).some((m) => m.id === model)) continue;
        try {
          const response = await send(url, {
            method: "POST",
            redirect: "error",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer " + key,
              "idempotency-key": record.id,
              "x-tenant-id": tenantId,
            },
            body: JSON.stringify({
              model,
              stream: true,
              stream_options: { include_usage: true },
              max_tokens: 512,
              messages: trace.sanitizedMessages ?? [
                { role: "user", content: trace.sanitizedPrompt },
              ],
            }),
            signal,
          });
          if (
            !response.ok ||
            !response.body ||
            !response.headers
              .get("content-type")
              ?.startsWith("text/event-stream")
          ) {
            await response.body?.cancel();
            if (response.status === 503) continue;
            break;
          }
          const data = response.body;
          async function* frames() {
            let pending = "",
              units = 0,
              complete = false;
            const reader = data
              .pipeThrough(new TextDecoderStream())
              .getReader();
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                pending += value;
                if (pending.length > 1048576)
                  throw Error("Oversized R38 frame");
                const lines = pending.split("\n");
                pending = lines.pop()!;
                for (const line of lines) {
                  if (!line.startsWith("data:")) continue;
                  const value = line.slice(5).trim();
                  if (value === "[DONE]") {
                    complete = true;
                    yield "data: [DONE]\n\n";
                    return;
                  }
                  const parsed = JSON.parse(value);
                  if (parsed.model && parsed.model !== model)
                    throw Error("Unapproved provider");
                  if (parsed.usage)
                    units = z
                      .number()
                      .int()
                      .min(0)
                      .max(10000000)
                      .parse(parsed.usage.total_tokens);
                  const chunk = parsed.choices?.[0]?.delta?.content;
                  if (typeof chunk === "string")
                    yield (
                      "data: " +
                        JSON.stringify({
                          model,
                          choices: [{ index: 0, delta: { content: chunk } }],
                        }) +
                        "\n\n"
                    );
                }
              }
              throw Error("Truncated R38 stream");
            } finally {
              await reader.cancel().catch(() => undefined);
              ledger.record({
                tenantId,
                actorId,
                featureId: "R36-F10",
                operation: "stream_tokens",
                units,
                latencyMs: Date.now() - started,
                statusCode: complete ? 200 : 502,
              });
            }
          }
          return { status: 200, stream: true, body: frames() };
        } catch {
          break;
        }
      }
      throw new HttpError(
        503,
        "UPSTREAM_FAILURE",
        "R38 did not accept the request",
      );
    },
  };
}
