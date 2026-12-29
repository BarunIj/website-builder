import { startPreviewRpc } from "../../../core/live/preview_rpc";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { sha256Hex } from "../auth/prod_auth_guard";
import { createProdSqliteDb, DrizzleApiKeyRepository } from "./db_repositories";
import { createFeatureServer, ModuleRegistry } from "./module_registry";
import type { FeatureModule } from "./module_registry";
import type { ProdDb } from "./db_repositories";
declare const registeredModules: ((db: ProdDb) => FeatureModule)[];

const options = z.object({
  WEBSITE_BUILDER_CI_DB: z
    .string()
    .trim()
    .min(1)
    .refine((v) => v !== ":memory:"),
  WEBSITE_BUILDER_AUTH_SECRET: z.string().trim().min(32),
  PREVIEW_GRPC_PORT: z.coerce.number().int().min(1024).max(65535).optional(),
  PORT: z.coerce.number().int().min(0).max(65535).default(8787),
});

async function start() {
  const env = options.parse(process.env);
  process.umask(0o077);
  const db = createProdSqliteDb(env.WEBSITE_BUILDER_CI_DB);
  const apiKeyRepo = new DrizzleApiKeyRepository(db);
  if (process.argv[2] === "issue-key") {
    try {
      const [tenantId, actorId, role] = z
        .tuple([
          z.string().trim().min(1).max(128),
          z.string().trim().min(1).max(128),
          z.enum(["viewer", "editor", "admin", "owner"]),
        ])
        .parse(process.argv.slice(3));
      const key = randomBytes(32).toString("base64url");
      await apiKeyRepo.createKey({
        keyId: randomUUID(),
        tenantId,
        actorId,
        roles: [role],
        keyHash: sha256Hex(key),
        expiresAt: Date.now() + 86400000,
      });
      process.stdout.write(key + "\n");
    } finally {
      db.$client.close();
    }
    return;
  }
  const registry = new ModuleRegistry();
  for (const mount of registeredModules)
    registry.registerFeatureModule(mount(db));
  const assets = new Map([
    [
      "/prod-control-plane",
      {
        type: "text/html; charset=utf-8",
        data: readFileSync(join(__dirname, "index.html")),
      },
    ],
    [
      "/ci.js",
      {
        type: "text/javascript; charset=utf-8",
        data: readFileSync(join(__dirname, "ci.js")),
      },
    ],
    [
      "/ci.css",
      {
        type: "text/css; charset=utf-8",
        data: readFileSync(join(__dirname, "ci.css")),
      },
    ],
  ]);
  const server = createFeatureServer({
    registry,
    auth: { apiKeyRepo, signingSecret: env.WEBSITE_BUILDER_AUTH_SECRET },
    assets,
  });
  const preview = env.PREVIEW_GRPC_PORT
    ? await startPreviewRpc(db, env.PREVIEW_GRPC_PORT)
    : undefined;
  server.listen(env.PORT, "127.0.0.1", () => {
    const address = server.address();
    if (address && typeof address !== "string")
      console.log("http://127.0.0.1:" + address.port + "/prod-control-plane");
  });
  const stop = () => {
    preview?.stop();
    server.close(() => db.$client.close());
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
start().catch((err) => {
  console.error(
    err instanceof z.ZodError
      ? "Invalid CI server configuration or command arguments"
      : "CI server startup failed",
  );
  process.exitCode = 1;
});
