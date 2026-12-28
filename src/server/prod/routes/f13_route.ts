import { and, eq, sql, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  websiteBuilderCloudeventsOutboxF13 as table,
  websiteBuilderF13WorkflowOutbox as outbox,
} from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  DrizzleWorkflowOutboxRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp, admin } from "../feature_http";
import { HttpError, type FeatureModule } from "../module_registry";
import { R03CloudEventsDurableWorkflowBridgeService } from "../../../../integrations/n8n/r03_cloudevents_durable_workflow_bridge_service";
import {
  WorkflowBridgeCreateSchema,
  WorkflowBridgePatchSchema,
} from "../../../../integrations/n8n/r03_cloudevents_durable_workflow_bridge_schema";
import { verifyWorkflowBridgeSignature } from "../../../../integrations/n8n/r03_cloudevents_durable_workflow_bridge_adapter";
import { TenantCircuitBreaker } from "../runtime_primitives";

export function createF13Module(
  db: ProdDb,
  config = {
    secret: process.env.WORKFLOW_SIGNING_SECRET,
    url: process.env.WORKFLOW_RECEIVER,
  },
  send: typeof fetch = fetch,
  clock = Date.now,
): FeatureModule {
  const secret = z.string().min(32).parse(config.secret);
  const target = z.string().url().parse(config.url);
  const url = new URL(target);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error("Use a private HTTPS receiver without embedded credentials");
  const state = new DrizzleFeatureStateRepository(db, table);
  const queue = new DrizzleWorkflowOutboxRepository(db);
  const service = new R03CloudEventsDurableWorkflowBridgeService(
    state,
    new DrizzleUsageLedgerRepository(db),
    { signingSecret: secret, workflowOutbox: queue },
  );
  const breaker = new TenantCircuitBreaker(5, 30000, 15000, clock);
  const mounted = featureHttp({
    db,
    table,
    prefix: "/api/v2/website_builder/r03-cloudevents-durable-workflow-bridge",
    createSchema: WorkflowBridgeCreateSchema.omit({
      simulateDegraded: true,
    }).strict(),
    patchSchema: WorkflowBridgePatchSchema.pick({
      expectedVersion: true,
    }).strict(),
    authorize(_, input) {
      if (input.targetUrl !== target)
        throw new HttpError(403, "RECEIVER_DENIED", "Unregistered receiver");
    },
    create: (args) => service.create(args),
    update: (args) => service.update({ ...args, patch: args.input }),
    remove: (args) => {
      const eventId = JSON.parse(
        state.findById(args.tenantId, args.id)!.payloadJson,
      ).eventId;
      db.update(outbox)
        .set({ status: "cancelled" })
        .where(
          and(
            eq(outbox.tenantId, args.tenantId),
            eq(outbox.eventId, eventId),
            eq(outbox.status, "pending"),
          ),
        )
        .run();
      service.softDelete(args);
    },
    view: (row) => {
      const { workflowId, eventId, eventType, dataHash } = JSON.parse(
        row.payloadJson,
      );
      return {
        id: row.id,
        status: row.status,
        version: row.version,
        payload: { workflowId, eventId, eventType, dataHash },
      };
    },
    action({ method, path, principal, body }) {
      if (method !== "POST" || path !== "/outbox/replay") return;
      admin(principal);
      const { eventId } = z
        .object({ eventId: z.string().min(1).max(128) })
        .strict()
        .parse(body);
      const tenantId = principal.tenantId;
      const count = db
        .update(outbox)
        .set({
          status: "pending",
          attempts: 0,
          nextAttemptAt: clock(),
          lastError: null,
        })
        .where(
          and(
            eq(outbox.tenantId, tenantId),
            eq(outbox.eventId, eventId),
            eq(outbox.status, "dead_letter"),
          ),
        )
        .run();
      if (!count.changes)
        throw new HttpError(
          409,
          "NOT_QUARANTINED",
          "Only failed events may be replayed",
        );
      changeState(tenantId, eventId, "queued");
      return { status: 200, body: { queued: true } };
    },
  });
  function changeState(tenantId: string, eventId: string, status: string) {
    const row = db
      .select()
      .from(table)
      .where(
        and(
          eq(table.tenantId, tenantId),
          isNull(table.deletedAt),
          sql`json_extract(${table.payloadJson}, '$.eventId')=${eventId}`,
        ),
      )
      .get();
    if (!row)
      throw new HttpError(409, "RETIRED", "Workflow record unavailable");
    state.updateWithOptimisticLock({
      tenantId,
      id: row.id,
      expectedVersion: row.version,
      payload: JSON.parse(row.payloadJson),
      status,
    });
  }
  return {
    ...mounted,
    async handle(request) {
      if (request.path !== "/outbox/poll" || request.method !== "POST")
        return mounted.handle(request);
      admin(request.principal);
      const { tenantId } = request.principal;
      const { limit } = z
        .object({ limit: z.number().int().min(1).max(10).default(1) })
        .strict()
        .parse(request.body);
      const results = [];
      for (const row of queue.claimPending(tenantId, limit, clock())) {
        if (breaker.isOpen(tenantId)) break;
        const scope = and(
          eq(outbox.tenantId, tenantId),
          eq(outbox.id, row.id),
          eq(outbox.status, "pending"),
        );
        const lease = clock() + 15000;
        const claimed = db
          .update(outbox)
          .set({ nextAttemptAt: lease })
          .where(and(scope, eq(outbox.nextAttemptAt, row.nextAttemptAt)))
          .run();
        if (!claimed.changes) continue;
        let delivered = false;
        const valid =
          row.targetUrl === target &&
          verifyWorkflowBridgeSignature({
            rawBody: row.envelopeJson,
            signatureHex: row.signatureHex,
            signingSecret: secret,
          });
        if (valid) {
          try {
            const r = await send(target, {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.timeout(5000),
              headers: {
                "content-type": "application/cloudevents+json",
                "x-signature-sha256": row.signatureHex,
                "idempotency-key": row.eventId,
              },
              body: row.envelopeJson,
            });
            await r.body?.cancel();
            delivered =
              (r.ok || r.status === 409) &&
              r.headers.get("x-event-id") === row.eventId;
          } catch {
            delivered = false;
          }
        }
        const outcome = db.$client
          .transaction(() => {
            const own = db
              .select({ id: outbox.id })
              .from(outbox)
              .where(and(scope, eq(outbox.nextAttemptAt, lease)))
              .get();
            if (!own || clock() >= lease) return "expired";
            const updated = delivered
              ? queue.markDelivered(tenantId, row.id, clock())
              : queue.nackOrDeadLetter({
                  tenantId,
                  id: row.id,
                  errorMessage: valid
                    ? "No matching receipt"
                    : "Invalid destination or signature",
                  backoffMs:
                    Math.min(60000, 1000 * 2 ** row.attempts) +
                    Math.floor(Math.random() * 250),
                  nowMs: clock(),
                });
            if (!updated) throw new Error("Outbox disappeared");
            if (updated.status !== "pending")
              changeState(tenantId, row.eventId, updated.status);
            return updated.status;
          })
          .immediate();
        if (delivered) breaker.recordSuccess(tenantId);
        else breaker.recordFailure(tenantId);
        results.push({ eventId: row.eventId, status: outcome });
      }
      return { status: 200, body: { results } };
    },
  };
}
