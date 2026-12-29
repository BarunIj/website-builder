import { z } from "zod";
import { websiteBuilderBillingEntitlementsF20 as table } from "../../../db/prod_schema";
import {
  DrizzleBillingUsageMeterRepository,
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { featureHttp, admin } from "../feature_http";
import { HttpError, type FeatureModule } from "../module_registry";
import { sha256Checksum } from "../runtime_primitives";
import { StripeUsageMeteringBillingService } from "../../../../billing/metering/stripe_usage_metering_self_serve_billing_service";
import {
  verifyStripeWebhookSignature,
  StripeWebhookSignatureError,
} from "../../../../billing/metering/stripe_usage_metering_self_serve_billing_adapter";
const windowKey = z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/);
const usage = z
  .object({ windowKey, usageQuantity: z.number().int().positive().max(10000) })
  .strict();
const actions = z.object({}).strict();
const eventSchema = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9]+$/),
  created: z.number().int().positive(),
  type: z.enum([
    "invoice.paid",
    "invoice.payment_failed",
    "customer.subscription.deleted",
  ]),
  data: z.object({
    object: z.object({
      id: z.string().min(3),
      customer: z.string().min(3),
      lines: z
        .object({
          data: z.array(
            z.object({
              price: z.object({ id: z.string() }).nullable().optional(),
              pricing: z
                .object({ price_details: z.object({ price: z.string() }) })
                .optional(),
            }),
          ),
        })
        .optional(),
    }),
  }),
});
const denied = () =>
  new HttpError(
    403,
    "BILLING_DENIED",
    "Invalid billing credentials or account",
  );
const unavailable = () =>
  new HttpError(503, "BILLING_UNAVAILABLE", "Billing service unavailable");
export function createF20Module(
  db: ProdDb,
  config = {
    secret: process.env.STRIPE_WEBHOOK_SECRET,
    customers: process.env.STRIPE_CUSTOMERS,
    price: process.env.STRIPE_PRO_PRICE,
    key: process.env.STRIPE_SECRET_KEY,
    returnUrl: process.env.STRIPE_RETURN_URL,
  },
  send: typeof fetch = fetch,
  clock = Date.now,
): FeatureModule {
  const secret = z.string().min(24).parse(config.secret);
  const customers = z
    .record(z.string(), z.string().regex(/^cus_[A-Za-z0-9]+$/))
    .parse(JSON.parse(config.customers ?? "{}"));
  if (new Set(Object.values(customers)).size !== Object.keys(customers).length)
    throw Error("Customer mapping must be unique");
  function customer(tenant: string) {
    if (!Object.hasOwn(customers, tenant)) throw denied();
    return customers[tenant];
  }
  const meters = new DrizzleBillingUsageMeterRepository(db);
  const service = new StripeUsageMeteringBillingService(
    new DrizzleFeatureStateRepository(db, table),
    new DrizzleUsageLedgerRepository(db),
    {
      usageMeters: meters,
      webhookSecret: secret,
    },
  );
  const receipt = db.$client.prepare(
    "SELECT status,quota,object_id as objectId,event_type as eventType FROM website_builder_f20_stripe_receipts WHERE tenant_id=? AND customer_id=? ORDER BY occurred_at DESC,priority DESC,event_id DESC LIMIT 1",
  );
  function entitlement(tenant: string) {
    return (
      (receipt.get(tenant, customer(tenant)) as
        | { quota: number; status: string }
        | undefined) ?? { status: "free", quota: 100 }
    );
  }
  function consumed(tenant: string, window: string) {
    return meters.sumUsage(tenant, window, "ai_tokens_1k");
  }
  const mod = featureHttp({
    db,
    table,
    prefix: "/api/v2/website_builder/stripe-usage-metering-self-serve-billing",
    writeRole: "admin",
    createSchema: usage,
    patchSchema: z
      .object({ expectedVersion: z.number().int().positive() })
      .strict(),
    create(args) {
      const { quota, status } = entitlement(args.tenantId);
      if (
        consumed(args.tenantId, args.input.windowKey) +
          args.input.usageQuantity >
        quota
      )
        throw new HttpError(
          409,
          "QUOTA_EXCEEDED",
          "Usage exceeds the current entitlement",
        );
      service.create({
        ...args,
        input: {
          ...args.input,
          planTier: status === "active" ? "pro" : "free",
          includedQuota: quota,
          hardCap: quota,
          overageUnitPriceMicros: 0,
          metricName: "ai_tokens_1k",
        },
      });
    },
    update: (args) => service.update(args),
    remove: (args) => service.softDelete(args),
    action(req) {
      const { tenantId } = req.principal;
      if (req.method === "GET" && req.path === "/entitlement")
        return { status: 200, body: entitlement(tenantId) };
      if (req.method !== "POST" || req.path !== "/webhook") return;
      admin(req.principal);
      const { rawPayload, signatureHeader } = z
        .object({
          rawPayload: z.string().min(2),
          signatureHeader: z.string().min(10),
        })
        .strict()
        .parse(req.body);
      const now = Math.floor(clock() / 1000);
      try {
        verifyStripeWebhookSignature({
          rawPayload,
          signatureHeader,
          secret,
          nowSec: now,
          toleranceSec: 300,
        });
      } catch (e) {
        if (e instanceof StripeWebhookSignatureError) throw denied();
        throw e;
      }
      let decoded: unknown;
      try {
        decoded = JSON.parse(rawPayload);
      } catch {
        throw new HttpError(400, "EVENT", "Invalid event");
      }
      const event = eventSchema.parse(decoded);
      const obj = event.data.object;
      if (obj.customer !== customer(tenantId) || event.created > now + 300)
        throw denied();
      const paid = event.type === "invoice.paid",
        cancelled = event.type === "customer.subscription.deleted";
      if (
        !cancelled &&
        (!config.price ||
          !obj.lines?.data.some(
            (line) =>
              (line.price?.id ?? line.pricing?.price_details.price) ===
              config.price,
          ))
      )
        throw denied();
      const checksum = sha256Checksum(rawPayload);
      const existing = db.$client
        .prepare(
          "SELECT tenant_id, checksum FROM website_builder_f20_stripe_receipts WHERE event_id=?",
        )
        .get(event.id) as { tenant_id: string; checksum: string } | undefined;
      if (
        existing &&
        (existing.tenant_id !== tenantId || existing.checksum !== checksum)
      )
        throw new HttpError(422, "EVENT_CHANGED", "Event identity changed");
      if (!existing) {
        db.$client
          .prepare(
            "INSERT INTO website_builder_f20_stripe_receipts (event_id,tenant_id,customer_id,object_id,event_type,occurred_at,status,quota,priority,checksum) VALUES (?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            event.id,
            tenantId,
            obj.customer,
            obj.id,
            event.type,
            event.created,
            paid ? "active" : cancelled ? "canceled" : "past_due",
            paid ? 10000 : 100,
            cancelled ? 3 : paid ? 1 : 2,
            checksum,
          );
      }
      return {
        status: 200,
        body: { ...entitlement(tenantId), deduplicated: Boolean(existing) },
      };
    },
  });
  return {
    ...mod,
    async handle(req) {
      const checkout = req.path === "/checkout";
      if ((!checkout && req.path !== "/portal") || req.method !== "POST")
        return mod.handle(req);
      admin(req.principal);
      actions.parse(req.body);
      if (req.url.search || !config.key || !config.price || !config.returnUrl)
        throw unavailable();
      const returnUrl = z.string().url().parse(config.returnUrl);
      if (new URL(returnUrl).protocol !== "https:") throw unavailable();
      const { tenantId, actorId } = req.principal;
      const body = new URLSearchParams({ customer: customer(tenantId) });
      if (checkout) {
        if (entitlement(tenantId).status === "active")
          throw new HttpError(409, "SUBSCRIBED", "Use the customer portal");
        body.set("mode", "subscription");
        body.set("line_items[0][price]", config.price);
        body.set("line_items[0][quantity]", "1");
        body.set("success_url", returnUrl);
        body.set("cancel_url", returnUrl);
      } else body.set("return_url", returnUrl);
      const key = z
        .string()
        .regex(/^[\w.:-]{1,128}$/)
        .parse(req.headers["idempotency-key"]);
      try {
        const path = checkout ? "checkout" : "billing_portal";
        const response = await send(
          "https://api.stripe.com/v1/" + path + "/sessions",
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + config.key,
              "Idempotency-Key": sha256Checksum([tenantId, actorId, path, key]),
            },
            redirect: "error",
            body,
            signal: AbortSignal.timeout(4000),
          },
        );
        if (!response.ok) throw unavailable();
        const url = new URL((await response.json()).url);
        if (
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          url.port ||
          url.hostname !==
            (checkout ? "checkout.stripe.com" : "billing.stripe.com")
        )
          throw unavailable();
        return { status: 200, body: { url: url.href } };
      } catch {
        throw unavailable();
      }
    },
  };
}
