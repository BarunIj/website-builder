import { and, eq, sql, isNull } from "drizzle-orm";
import * as grpc from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import { resolve } from "node:path";
import { z } from "zod";
import {
  DrizzleApiKeyRepository,
  type ProdDb,
} from "../../src/server/prod/db_repositories";
import { websiteBuilderCoreF05StateF05 as table } from "../../src/db/prod_schema";
import { authenticateAndAuthorize } from "../../src/server/auth/prod_auth_guard";
import { TenantRateLimiter } from "../../src/server/prod/runtime_primitives";
import { policyFor } from "./preview_policy";

export const serviceDefinition = () => {
  const proto = grpc.loadPackageDefinition(
    loadSync(resolve("core/live/preview.proto")),
  );
  return (proto.preview as grpc.GrpcObject)
    .PreviewPolicy as grpc.ServiceClientConstructor;
};
const check = z
  .object({
    id: z.string().uuid(),
    version: z.number().int().positive(),
    checksum: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export async function startPreviewRpc(
  db: ProdDb,
  port: number,
  limiter = new TenantRateLimiter(),
) {
  const server = new grpc.Server({
    "grpc.max_receive_message_length": 2048,
    "grpc.max_concurrent_streams": 48,
  });
  const apiKeyRepo = new DrizzleApiKeyRepository(db);
  const rows = db
    .select()
    .from(table)
    .where(
      and(
        eq(table.tenantId, sql.placeholder("tenantId")),
        eq(table.id, sql.placeholder("id")),
        isNull(table.deletedAt),
      ),
    )
    .limit(1)
    .prepare();
  const policy = policyFor(db);
  const handle: grpc.handleUnaryCall<
    unknown,
    { allowed: boolean; checksum: string }
  > = async (call, done) => {
    const deny = (code: grpc.status) =>
      done({ code, message: "Preview check denied" });
    try {
      const keys = call.metadata.get("x-api-key");
      if (
        keys.length !== 1 ||
        typeof keys[0] !== "string" ||
        call.metadata.get("authorization").length
      )
        return deny(grpc.status.UNAUTHENTICATED);
      const auth = await authenticateAndAuthorize(
        { headers: call.metadata.getMap() as Record<string, string> },
        { apiKeyRepo },
        { requiredRole: "viewer" },
      );
      if (!auth.ok) return deny(grpc.status.PERMISSION_DENIED);
      const { tenantId } = auth.principal;
      if (!limiter.consume(tenantId).allowed)
        return deny(grpc.status.RESOURCE_EXHAUSTED);
      const parsed = check.safeParse(call.request);
      if (!parsed.success) return deny(grpc.status.INVALID_ARGUMENT);
      const { id, version, checksum } = parsed.data;
      const row = rows.get({ tenantId, id });
      if (
        !row ||
        row.version !== version ||
        row.auditChecksum !== checksum ||
        !policy.verify(row) ||
        JSON.parse(row.payloadJson).evaluation?.allowed !== true
      )
        return deny(grpc.status.PERMISSION_DENIED);
      done(null, { allowed: true, checksum: row.auditChecksum });
    } catch {
      deny(grpc.status.INTERNAL);
    }
  };
  server.addService(serviceDefinition().service, { check: handle });
  const bound = await new Promise<number>((resolve, reject) =>
    server.bindAsync(
      "127.0.0.1:" + port,
      grpc.ServerCredentials.createInsecure(),
      (err, p) => (err ? reject(err) : resolve(p)),
    ),
  );
  return { port: bound, stop: () => server.forceShutdown() };
}
