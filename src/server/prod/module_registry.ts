import { attachRevisions } from "./revision_channel";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { z } from "zod";
import {
  authenticateAndAuthorize,
  type AuthGuardConfig,
  type VerifiedPrincipal,
  type ProdRole,
} from "../auth/prod_auth_guard";
import { TenantRateLimiter } from "./runtime_primitives";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export interface FeatureRequest {
  signal?: AbortSignal;
  principal: VerifiedPrincipal;
  method: string;
  path: string;
  url: URL;
  body: unknown;
  headers: IncomingMessage["headers"];
}
export type FeatureResponse =
  | { status: number; body: unknown; stream?: false }
  | { status: 200; body: string | AsyncIterable<string>; stream: true };
export interface FeatureModule {
  revision?(
    tenant: string,
    id: string,
  ): { version: number; checksum: string } | null;
  prefixes: readonly string[];
  role(method: string): ProdRole;
  handle(request: FeatureRequest): FeatureResponse | Promise<FeatureResponse>;
}

export class ModuleRegistry {
  private readonly modules = new Map<string, FeatureModule>();
  registerFeatureModule(feature: FeatureModule) {
    const prefixes = feature.prefixes;
    if (
      !prefixes.length ||
      new Set(prefixes).size !== prefixes.length ||
      prefixes.some(
        (p) =>
          !/^\/api\/v2\/website_builder\/[a-z0-9-]+$/.test(p) ||
          this.modules.has(p),
      )
    ) {
      throw new Error("Invalid or duplicate feature path");
    }
    for (const prefix of prefixes) this.modules.set(prefix, feature);
  }
  resolve(pathname: string) {
    const prefix = pathname.split("/").slice(0, 5).join("/");
    const module = this.modules.get(prefix);
    if (!module) throw new HttpError(404, "NOT_FOUND", "Unknown feature");
    return { module, path: pathname.slice(prefix.length) };
  }
}

const MAX_BYTES = 1024 * 1024;
async function readJson(req: IncomingMessage): Promise<unknown> {
  if (
    req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  )
    throw new HttpError(415, "EXPECTED_JSON", "Send application/json");
  const oversized = new HttpError(413, "TOO_LARGE", "Request exceeds 1 MiB");
  if (Number(req.headers["content-length"]) > MAX_BYTES) throw oversized;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BYTES) throw oversized;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Invalid JSON");
  }
}

export function createFeatureServer(options: {
  registry: ModuleRegistry;
  auth: AuthGuardConfig;
  limiter?: TenantRateLimiter;
  assets?: ReadonlyMap<string, { type: string; data: Buffer }>;
}) {
  const limiter = options.limiter ?? new TenantRateLimiter();
  const server = createServer(
    { requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 16384 },
    async (req: IncomingMessage, res: ServerResponse) => {
      const correlation_id = randomUUID();
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Request-Id", correlation_id);
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      );
      const json = (status: number, body: unknown) => {
        res.writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify(body));
      };
      try {
        const method = req.method ?? "";
        if (
          !req.url?.startsWith("/") ||
          req.url.startsWith("//") ||
          req.url.includes("\\")
        )
          throw new HttpError(400, "BAD_URL", "Invalid path");
        const url = new URL(req.url, "http://localhost");
        const origin = req.headers.origin;
        if (
          origin &&
          origin !== "http://" + req.headers.host &&
          origin !== "https://" + req.headers.host
        )
          throw new HttpError(403, "ORIGIN_DENIED", "Use the same origin");
        const asset = options.assets?.get(url.pathname);
        if (asset && method === "GET") {
          res.writeHead(200, { "Content-Type": asset.type });
          res.end(asset.data);
          return;
        }
        const { module, path } = options.registry.resolve(url.pathname);
        for (const header of [
          "x-api-key",
          "authorization",
          "idempotency-key",
          "if-match",
        ]) {
          if ((req.headersDistinct[header]?.length ?? 0) > 1)
            throw new HttpError(
              400,
              "DUPLICATE_HEADER",
              "Ambiguous request headers",
            );
        }
        if (req.headers.authorization && req.headers["x-api-key"])
          throw new HttpError(400, "AMBIGUOUS_AUTH", "Use one credential");
        const auth = await authenticateAndAuthorize(req, options.auth, {
          requiredRole: module.role(method),
        });
        if (!auth.ok) throw new HttpError(auth.status, auth.code, auth.message);
        const limit = limiter.consume(auth.principal.tenantId);
        if (!limit.allowed) {
          res.setHeader("Retry-After", limit.retryAfterSec);
          throw new HttpError(
            429,
            "RATE_LIMIT",
            "Tenant request limit reached",
          );
        }
        const body =
          method === "POST" || method === "PATCH"
            ? await readJson(req)
            : undefined;
        const disconnected = new AbortController();
        res.once("close", () => disconnected.abort());
        const result = await module.handle({
          signal: disconnected.signal,
          method,
          url,
          body,
          path,
          headers: req.headers,
          principal: auth.principal,
        });
        if (method !== "GET" && result.status < 300)
          notify(module, auth.principal.tenantId, path);
        if (result.stream) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
          });
          if (typeof result.body === "string") res.end(result.body);
          else
            await pipeline(Readable.from(result.body), res, {
              signal: disconnected.signal,
            });
        } else json(result.status, result.body);
      } catch (err) {
        if (res.headersSent || res.destroyed) {
          res.destroy();
          return;
        }
        if (!req.complete) {
          res.setHeader("Connection", "close");
          req.resume();
        }
        const problem =
          err instanceof HttpError
            ? err
            : err instanceof z.ZodError
              ? new HttpError(
                  400,
                  "INVALID_INPUT",
                  "Check the request body and parameters",
                )
              : new HttpError(
                  500,
                  "INTERNAL_ERROR",
                  "Unable to process the request",
                );
        if (problem.status >= 500)
          console.error(
            JSON.stringify({
              correlation_id,
              code: problem.code,
              type: err instanceof Error ? err.name : "unknown",
            }),
          );
        json(problem.status, {
          error: {
            code: problem.code,
            message: problem.message,
            correlation_id,
            retryable: problem.status === 429 || problem.status >= 500,
            degraded_fallback_used: false,
          },
        });
      }
    },
  );
  const notify = attachRevisions(
    server,
    options.registry,
    options.auth,
    limiter,
  );
  return server;
}
