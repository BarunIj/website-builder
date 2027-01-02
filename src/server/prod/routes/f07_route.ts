import { admin } from "../feature_http";
import { z } from "zod";
import { HttpError } from "../module_registry";
import { verifyWebhookSignature } from "../../../../core/one-click/one_click_cloud_edge_deployment_bridge_adapter";
import { websiteBuilderCoreF07StateF07 as table } from "../../../db/prod_schema";
import {
  DrizzleDurableQueueRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp } from "../feature_http";
import type { FeatureModule } from "../module_registry";
import { OneClickCloudEdgeDeploymentBridgeService } from "../../../../core/one-click/one_click_cloud_edge_deployment_bridge_service";
import {
  CloudEdgeDeployCreateSchema,
  CloudEdgeDeployPatchSchema,
} from "../../../../core/one-click/one_click_cloud_edge_deployment_bridge_schema";
import { and, eq, sql } from "drizzle-orm";
import { websiteBuilderF07DurableQueue as queue } from "../../../db/prod_schema";

// Submitting a deployment persists a queue item. Delivery requires a separate authenticated worker. A queued job is not a deployment receipt.
export function createF07Module(
  db: ProdDb,
  config: { url?: string; token?: string; secret?: string } = {
    url: process.env.EDGE_DISPATCH_URL,
    token: process.env.EDGE_DISPATCH_TOKEN,
    secret: process.env.EDGE_CALLBACK_SECRET,
  },
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
): FeatureModule {
  const service = new OneClickCloudEdgeDeploymentBridgeService(
    new DrizzleFeatureStateRepository(db, table),
    new DrizzleUsageLedgerRepository(db),
    {
      requireReceipt: true,
      durableQueue: new DrizzleDurableQueueRepository(db),
    },
  );
  const mounted = featureHttp({
    db,
    table,
    prefix: "/api/v2/website_builder/one-click-cloud-edge-deployment-bridge",
    createSchema: CloudEdgeDeployCreateSchema.omit({
      simulateDegraded: true,
      webhookUrl: true,
    }).strict(),
    patchSchema: CloudEdgeDeployPatchSchema.pick({
      expectedVersion: true,
    }).strict(),
    create: (args) => service.create(args),
    update: (args) => service.update(args),
    remove: (args) => {
      db.delete(queue)
        .where(
          and(
            eq(queue.tenantId, args.tenantId),
            eq(queue.status, "pending"),
            sql`json_extract(${queue.payloadJson}, '$.deploymentId') = ${args.id}`,
          ),
        )
        .run();
      service.softDelete(args);
    },
    view(row) {
      const {
        projectId,
        targetProvider,
        region,
        artifactDigest,
        deploymentDigest,
      } = JSON.parse(row.payloadJson);
      return {
        id: row.id,
        version: row.version,
        status: row.status,
        payload: {
          projectId,
          targetProvider,
          region,
          artifactDigest,
          deploymentDigest,
          ...(row.status === "deployed" || row.status === "rolled_back"
            ? {
                deploymentUrl: JSON.parse(row.payloadJson).receipt
                  ?.deploymentUrl,
              }
            : {}),
        },
      };
    },
  });
  return {
    ...mounted,
    async handle(request) {
      const route = /^\/([\w-]{1,128})\/(dispatch|callback|rollback)$/.exec(
        request.path,
      );
      if (!route || request.method !== "POST") return mounted.handle(request);
      admin(request.principal);
      if (request.url.search)
        throw new HttpError(400, "INVALID_QUERY", "No query expected");
      const callback = route[2] === "callback";
      const rollback = route[2] === "rollback";
      const version = z.number().int().positive();
      const data = callback
        ? z
            .object({
              expectedVersion: version,
              receipt: z.string().min(1).max(65536),
            })
            .strict()
            .parse(request.body)
        : z.object({ expectedVersion: version }).strict().parse(request.body);
      const { expectedVersion } = data;
      const { tenantId, actorId } = request.principal,
        id = route[1];
      const repo = new DrizzleFeatureStateRepository(db, table);
      const conflict = () =>
        new HttpError(409, "STALE", "Refresh the current record");
      const read = () => {
        const row = repo.findById(tenantId, id);
        if (!row || row.version !== expectedVersion) throw conflict();
        return row;
      };
      const row = read(),
        p = JSON.parse(row.payloadJson);
      const { url, token, secret } = config;
      if (
        !url ||
        !URL.canParse(url) ||
        new URL(url).protocol !== "https:" ||
        new URL(url).username ||
        new URL(url).password ||
        !token?.trim() ||
        !secret ||
        secret.length < 32 ||
        secret === token
      )
        throw new HttpError(503, "UNCONFIGURED", "Provider is unavailable");
      if (
        rollback &&
        (row.status !== "unhealthy" ||
          p.receipt?.status !== "unhealthy" ||
          !p.receipt?.restoreRevision)
      )
        throw conflict();
      const job = db
        .select()
        .from(queue)
        .where(
          and(
            eq(queue.tenantId, tenantId),
            eq(queue.status, "pending"),
            sql`json_extract(${queue.payloadJson}, '$.deploymentId') = ${id}`,
          ),
        )
        .get();
      if (
        p.degraded ||
        (!rollback &&
          (!job ||
            JSON.parse(job.payloadJson).deploymentDigest !==
              p.deploymentDigest))
      )
        throw conflict();
      const payload = {
        tenantId,
        deploymentId: id,
        ...(rollback
          ? { action: "rollback", restoreRevision: p.receipt.restoreRevision }
          : {}),
        projectId: p.projectId,
        targetProvider: p.targetProvider,
        region: p.region,
        artifactDigest: p.artifactDigest,
        deploymentDigest: p.deploymentDigest,
      };
      try {
        let raw: string, signature: string;
        if ("receipt" in data && typeof data.receipt === "string") {
          const header = request.headers["x-signature-sha256"];
          if (
            row.status !== "submitted" ||
            typeof header !== "string" ||
            !verifyWebhookSignature(data.receipt, header, secret)
          )
            throw new HttpError(
              403,
              "INVALID_CALLBACK",
              "Invalid deployment callback",
            );
          raw = data.receipt;
          signature = header;
        } else {
          if (!rollback && row.status !== "queued") throw conflict();
          const response = await send(url, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(10000),
            headers: {
              "content-type": "application/json",
              authorization: "Bearer " + token,
              "idempotency-key":
                tenantId + "-" + id + (rollback ? "-rollback" : ""),
            },
            body: JSON.stringify(payload),
          });
          if (response.status === 202) {
            await response.body?.cancel();
            if (rollback) throw new Error("Rollback requires confirmation");
            return db.transaction(() => {
              read();
              const updated = repo.updateWithOptimisticLock({
                tenantId,
                id,
                expectedVersion,
                status: "submitted",
                payload: { ...p, dispatchedBy: actorId },
              });
              if (!updated) throw conflict();
              return {
                status: 202,
                body: {
                  deploymentId: id,
                  status: "submitted",
                  version: updated.version,
                },
              };
            });
          }
          if (!response.ok || !response.body) throw new Error();
          const parts: Uint8Array[] = [];
          let size = 0;
          const reader = response.body.getReader();
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.length;
            if (size > 65536) {
              await reader.cancel();
              throw new Error();
            }
            parts.push(chunk.value);
          }
          raw = Buffer.concat(parts).toString("utf8");
          signature = response.headers.get("x-signature-sha256") ?? "";
        }
        if (!verifyWebhookSignature(raw, signature, secret)) throw new Error();
        const identity = {
          tenantId: z.literal(tenantId),
          deploymentId: z.literal(id),
          deploymentDigest: z.literal(String(p.deploymentDigest)),
        };
        const deploymentUrl = z
          .string()
          .url()
          .startsWith("https://")
          .refine((value) => {
            const u = new URL(value);
            return !u.username && !u.password;
          });
        const rawReceipt: unknown = JSON.parse(raw);
        const receipt = rollback
          ? z
              .object({
                ...identity,
                status: z.literal("rolled_back"),
                restoreRevision: z.literal(String(p.receipt.restoreRevision)),
                deploymentUrl,
              })
              .strict()
              .parse(rawReceipt)
          : z
              .discriminatedUnion("status", [
                z
                  .object({
                    ...identity,
                    status: z.literal("deployed"),
                    deploymentUrl,
                  })
                  .strict(),
                z
                  .object({
                    ...identity,
                    status: z.literal("unhealthy"),
                    restoreRevision: z
                      .string()
                      .regex(/^[a-zA-Z0-9._:-]{1,128}$/),
                  })
                  .strict(),
              ])
              .parse(rawReceipt);
        return db.transaction(() => {
          read();
          const current = new DrizzleDurableQueueRepository(db);
          if (
            !rollback &&
            (!job || current.findById(tenantId, job.id)?.status !== "pending")
          )
            throw conflict();
          const updated = repo.updateWithOptimisticLock({
            tenantId,
            id,
            expectedVersion,
            status: receipt.status,
            payload: {
              ...p,
              ...("deploymentUrl" in receipt
                ? { deploymentUrl: receipt.deploymentUrl }
                : {}),
              ...(rollback
                ? { failedReceipt: p.receipt, rolledBackBy: actorId }
                : {}),
              dispatchedBy: p.dispatchedBy ?? actorId,
              confirmedBy: actorId,
              receipt,
            },
          });
          if (
            !updated ||
            (!rollback && (!job || !current.ack(tenantId, job.id)))
          )
            throw conflict();
          return { status: 200, body: { receipt, version: updated.version } };
        });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(
          502,
          "INVALID_RECEIPT",
          "Provider returned no valid receipt",
        );
      }
    },
  };
}
