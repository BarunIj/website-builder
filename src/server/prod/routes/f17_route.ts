import { z } from "zod";
import {
  archiveConfig,
  catalog,
  configured,
  receiptSchema,
  restore,
  snapshot,
  type ArchiveConfig,
} from "../../../../db/storage/partition_archive";
import {
  computeTenantShard,
  formatTimeBucket,
  buildPartitionName,
} from "../../../../db/storage/postgres_object_store_partitioning_backup_adapter";
import {
  CLOUD_EVENT_TYPE_F17,
  FEATURE_ID_F17,
} from "../../../../db/storage/postgres_object_store_partitioning_backup_schema";
import { websiteBuilderStoragePartitionCatalogF17 as table } from "../../../db/prod_schema";
import {
  DrizzleBackupSnapshotRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { admin, featureHttp, type Actor } from "../feature_http";
import { HttpError, type FeatureModule } from "../module_registry";
import {
  TenantCircuitBreaker,
  buildCloudEvent,
  formatSseStream,
} from "../runtime_primitives";

const expected = z
  .object({ expectedVersion: z.number().int().positive().safe() })
  .strict();
export function createF17Module(
  db: ProdDb,
  config: ArchiveConfig = archiveConfig(),
): FeatureModule {
  const repo = new DrizzleFeatureStateRepository(db, table);
  const usage = new DrizzleUsageLedgerRepository(db);
  const archives = new DrizzleBackupSnapshotRepository(db);
  const breaker = new TenantCircuitBreaker();
  const stale = () =>
    new HttpError(409, "STALE", "Refresh the catalog before retrying");
  const meter = (
    { tenantId, actorId }: Actor,
    operation: string,
    statusCode: number,
    start = performance.now(),
  ) => {
    usage.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID_F17,
      operation: "partition_catalog." + operation,
      units: 1,
      statusCode,
      latencyMs: Math.max(1, Math.round(performance.now() - start)),
    });
  };
  const mounted = featureHttp({
    db,
    table,
    writeRole: "admin",
    prefix: "/api/v2/website_builder/postgres-object-store-partitioning-backup",
    createSchema: catalog,
    patchSchema: expected
      .extend({ retentionDays: z.number().int().min(1).max(3650).optional() })
      .strict(),
    create(args) {
      repo.create({
        tenantId: args.tenantId,
        idempotencyKey: args.idempotencyKey,
        status: "planned",
        payload: { plan: args.input },
      });
      meter(args, "create", 201);
    },
    update(args) {
      const row = repo.findById(args.tenantId, args.id);
      if (!row || row.status !== "planned") throw stale();
      const plan = catalog.parse(JSON.parse(row.payloadJson).plan);
      if (args.input.retentionDays !== undefined)
        plan.retentionDays = args.input.retentionDays;
      repo.updateWithOptimisticLock({
        tenantId: args.tenantId,
        id: args.id,
        expectedVersion: args.input.expectedVersion,
        status: "planned",
        payload: { plan },
      });
      meter(args, "update", 200);
    },
    remove(args) {
      if (!repo.softDelete(args)) throw stale();
      meter(args, "delete", 200);
    },
    action(req) {
      const match = /^\/([\w-]{1,128})\/events$/.exec(req.path);
      if (match && req.method === "GET") {
        const row = repo.findById(req.principal.tenantId, match[1]);
        if (!row) throw new HttpError(404, "NOT_FOUND", "Catalog unavailable");
        const event = buildCloudEvent({
          type: CLOUD_EVENT_TYPE_F17,
          source: "/r36/f17",
          subject: row.id,
          data: {
            version: row.version,
            status: row.status,
            checksum: row.auditChecksum,
          },
        });
        return {
          status: 200,
          stream: true,
          body: formatSseStream([
            { id: row.id, event: event.type, data: event },
          ]),
        };
      }
    },
  });
  return {
    ...mounted,
    async handle(req) {
      const match = /^\/([\w-]{1,128})\/(backup|restore)$/.exec(req.path);
      if (!match || req.method !== "POST") return mounted.handle(req);
      admin(req.principal);
      if (req.url.search) throw new HttpError(400, "QUERY", "Unexpected query");
      const { expectedVersion } = expected.parse(req.body);
      const { tenantId } = req.principal;
      const [, id, operation] = match;
      const read = () => {
        const row = repo.findById(tenantId, id);
        if (
          !row ||
          row.version !== expectedVersion ||
          row.status !== (operation === "backup" ? "planned" : "verified")
        )
          throw stale();
        return row;
      };
      const row = read(),
        payload = JSON.parse(row.payloadJson);
      const plan = catalog.parse(payload.plan);
      if (!configured(config, plan) || breaker.isOpen(tenantId))
        throw new HttpError(
          503,
          "UNAVAILABLE",
          "Backup storage is unavailable",
        );
      const signal = req.signal ?? new AbortController().signal;
      const start = performance.now();
      const previous =
        operation === "restore"
          ? receiptSchema.parse(payload.receipt)
          : undefined;
      if (previous && previous.expiresAt <= Date.now())
        throw new HttpError(410, "EXPIRED", "Backup retention has expired");
      try {
        const receipt =
          previous ?? (await snapshot(config, tenantId, id, plan, signal));
        const recovery = previous
          ? await restore(config, tenantId, id, plan, previous, signal)
          : undefined;
        signal.throwIfAborted();
        const result = db.$client
          .transaction(() => {
            read();
            if (!previous) {
              const bucket = formatTimeBucket(
                plan.timestampIso,
                plan.rangeGranularity,
              );
              const shardIndex = computeTenantShard(tenantId, plan.shardCount);
              archives.createSnapshot({
                tenantId,
                partitionName: buildPartitionName(
                  plan.tableName,
                  shardIndex,
                  bucket.bucketKey,
                ),
                shardIndex,
                bucketRange: bucket.bucketRange,
                storageUri: receipt.objectKey,
                manifestSha256: receipt.sha256,
                rowCount: receipt.rowCount,
                sizeBytes: receipt.sizeBytes,
                status: "verified",
              });
            }
            const updated = repo.updateWithOptimisticLock({
              tenantId,
              id,
              expectedVersion,
              status: recovery ? "restored" : "verified",
              payload: { plan, receipt, recovery },
            });
            if (!updated) throw stale();
            meter(req.principal, operation, 200, start);
            return {
              status: updated.status,
              version: updated.version,
              receipt,
              recovery,
            };
          })
          .immediate();
        breaker.recordSuccess(tenantId);
        return { status: 200, body: result };
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (!signal.aborted) breaker.recordFailure(tenantId);
        throw new HttpError(
          502,
          "UNVERIFIED",
          "Storage verification failed. Refresh and retry.",
        );
      }
    },
  };
}
