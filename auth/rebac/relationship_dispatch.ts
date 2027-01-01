import { randomUUID } from "node:crypto";
import { eq, ne, and, asc, sql } from "drizzle-orm";
import { z } from "zod";
import { websiteBuilderF09Outbox as outbox } from "../../src/db/prod_schema";
import {
  type ProdDb,
  DrizzleRebacStoreRepository,
} from "../../src/server/prod/db_repositories";
import { sha256Checksum } from "../../src/server/prod/runtime_primitives";
import {
  RebacTupleSchema,
  type RebacTuple,
} from "./r22_authzed_rebac_tenant_isolation_schema";
import { F09_EVENT_TYPE } from "./r22_authzed_rebac_tenant_isolation_service";

export type Remote = { endpoint: string; token: string; send?: typeof fetch };
export const subjectPattern =
  /^(user|group|workspace|project|deployment|secret_vault):([\w./-]{1,128})(?:#(member|owner|editor|viewer|billing_admin|parent))?$/;
const mutation = z
  .object({
    operation: z.enum(["grant", "revoke"]),
    tuples: z.array(RebacTupleSchema.strict()).min(1).max(100),
  })
  .strict();
const ack = z.object({
  writtenAt: z.object({ token: z.string().min(1).max(512) }),
});
function relationship(tenant: string, t: RebacTuple) {
  const parsed = subjectPattern.exec(t.subject);
  if (!parsed || t.objectTenantId !== tenant)
    throw Error("Invalid relationship in queue");
  const [, objectType, id, optionalRelation] = parsed;
  // Application graph IDs never overlap the administrator's workspace identities.
  const scope = (value: string) => "r22_" + sha256Checksum([tenant, value]);
  return {
    resource: { objectType: t.objectType, objectId: scope(t.objectId) },
    relation: t.relation,
    subject: {
      object: { objectType, objectId: scope(id) },
      ...(optionalRelation ? { optionalRelation } : {}),
    },
  };
}

export async function dispatchRelationships(
  db: ProdDb,
  remote: Remote,
  tenant: string,
  limit: number,
  now: () => number,
) {
  const store = new DrizzleRebacStoreRepository(db);
  const entries = [];
  for (let i = 0; i < limit; i++) {
    // Only the oldest undelivered event may proceed. Lease it under a short
    // write transaction, then release SQLite before making a network request.
    const lease = "sending:" + (now() + 30000) + ":" + randomUUID();
    const item = db.$client
      .transaction(() => {
        const row = db
          .select()
          .from(outbox)
          .where(
            and(eq(outbox.tenantId, tenant), ne(outbox.status, "dispatched")),
          )
          .orderBy(asc(outbox.createdAt), sql.raw("rowid"))
          .limit(1)
          .get();
        if (!row) return;
        if (
          row.status !== "pending" &&
          !(
            row.status.startsWith("sending:") &&
            Number(row.status.split(":")[1]) <= now()
          )
        )
          return;
        db.update(outbox)
          .set({ status: lease, attempts: row.attempts + 1 })
          .where(and(eq(outbox.tenantId, tenant), eq(outbox.id, row.id)))
          .run();
        return row;
      })
      .immediate();
    if (!item) break;
    const held = and(
      eq(outbox.tenantId, tenant),
      eq(outbox.id, item.id),
      eq(outbox.status, lease),
    );
    try {
      if (item.eventType !== F09_EVENT_TYPE) throw Error("Unsupported event");
      const payload = JSON.parse(item.payloadJson);
      let revision: string;
      if (payload.operation === undefined) {
        // Decision events are audit records, never permission mutations.
        z.object({
          tenantId: z.literal(tenant),
          auditChecksum: z.string().min(1),
          id: z.string().min(1),
        }).parse(payload);
        revision = "audit";
      } else {
        const { tuples } = mutation.parse(payload);
        const current = store.listTuplesByTenant(tenant);
        const updates = tuples.map((t) => {
          // Reconcile to the committed graph even if a grant was revoked offline.
          const present = current.some(
            (r) =>
              r.objectType === t.objectType &&
              r.objectId === t.objectId &&
              r.relation === t.relation &&
              r.subject === t.subject,
          );
          return {
            operation: present ? "OPERATION_TOUCH" : "OPERATION_DELETE",
            relationship: relationship(tenant, t),
          };
        });
        const result = await (remote.send ?? fetch)(
          new URL("/v1/relationships/write", remote.endpoint),
          {
            method: "POST",
            headers: {
              authorization: "Bearer " + remote.token,
              "content-type": "application/json",
              "idempotency-key": item.id,
            },
            redirect: "error",
            signal: AbortSignal.timeout(5000),
            body: JSON.stringify({ updates }),
          },
        );
        if (!result.ok) throw Error("Relationship delivery rejected");
        revision = ack.parse(await result.json()).writtenAt.token;
      }
      const dispatchedAt = now();
      const receiptHash = sha256Checksum({
        tenant,
        id: item.id,
        revision,
        payload: item.payloadJson,
        dispatchedAt,
      });
      const changed = db
        .update(outbox)
        .set({ status: "dispatched", receiptHash, dispatchedAt })
        .where(held)
        .run();
      if (changed.changes !== 1) throw Error("Lease expired");
      entries.push({ id: item.id, dispatchedAt, receiptHash });
    } catch (error) {
      db.update(outbox).set({ status: "pending" }).where(held).run();
      throw error;
    }
  }
  return { replayedCount: entries.length, entries };
}
