import { it, expect, vi } from "vitest";
import { contract, openFixture } from "./http";
import { createF20Module } from "../../src/server/prod/routes/f20_route";
import { signStripeWebhookPayload } from "../../billing/metering/stripe_usage_metering_self_serve_billing_adapter";
const input = { windowKey: "2026-12", usageQuantity: 20 };
const config = {
  secret: "whsec_" + "x".repeat(48),
  customers: JSON.stringify({ one: "cus_one", two: "cus_two" }),
  key: "mock-only",
  returnUrl: "https://return.invalid/account",
  price: "price_pro",
};
const now = 1798459290;
contract((db) => createF20Module(db, config, vi.fn<typeof fetch>()), input, {
  ...input,
  usageQuantity: 2,
});
function event(id: string, type: string, created: number, price = "price_pro") {
  const rawPayload = JSON.stringify({
    id: "evt_" + id,
    type,
    created,
    data: {
      object: {
        id: "in_" + id,
        customer: "cus_one",
        lines: { data: [{ price: { id: price } }] },
      },
    },
  });
  return {
    rawPayload,
    signatureHeader: signStripeWebhookPayload(rawPayload, config.secret, now),
  };
}
it("checks ownership, signatures and prices, stores exactly one audit receipt, never reactivates on stale deliveries", async () => {
  const f = await openFixture(
    (db) =>
      createF20Module(db, config, vi.fn<typeof fetch>(), () => now * 1000),
    ":memory:",
  );
  try {
    const paid = event("first", "invoice.paid", now - 15);
    const post = (body: object) => f.call("POST", "/webhook", body);
    expect((await f.call("POST", "/webhook", paid, f.peer)).status).toBe(403);
    expect(
      (await post({ ...paid, rawPayload: paid.rawPayload + " " })).status,
    ).toBe(403);
    expect(
      (await post(event("fake", "invoice.paid", now - 15, "other"))).status,
    ).toBe(403);
    expect(await (await post(paid)).json()).toMatchObject({
      status: "active",
      quota: 10000,
      deduplicated: false,
    });
    expect(await (await post(paid)).json()).toMatchObject({
      deduplicated: true,
    });
    expect((await post(event("first", "invoice.paid", now - 16))).status).toBe(
      422,
    );
    expect(
      await (
        await post(event("late", "invoice.payment_failed", now - 9))
      ).json(),
    ).toMatchObject({ status: "past_due", quota: 100 });
    expect(
      await (await post(event("old", "invoice.paid", now - 12))).json(),
    ).toMatchObject({ status: "past_due" });
    expect(
      await (
        await post(event("stop", "customer.subscription.deleted", now))
      ).json(),
    ).toMatchObject({ status: "canceled" });
    expect(
      await (await post(event("same", "invoice.paid", now))).json(),
    ).toMatchObject({ status: "canceled" });
    expect(await (await f.call("GET", "/entitlement")).json()).toMatchObject({
      quota: 100,
    });
    expect(
      await (await f.call("GET", "/entitlement", undefined, f.peer)).json(),
    ).toMatchObject({ status: "free" });
    expect(
      f.db.$client
        .prepare(
          "SELECT COUNT(*) AS n FROM website_builder_f20_stripe_receipts",
        )
        .get(),
    ).toEqual({ n: 5 });
  } finally {
    f.close();
  }
});
it("does not let deletion erase usage or clients set their own prices or limits", async () => {
  const f = await openFixture(
    (db) => createF20Module(db, config, vi.fn<typeof fetch>()),
    ":memory:",
  );
  try {
    expect(
      (await f.call("POST", "", { ...input, planTier: "pro" })).status,
    ).toBe(400);
    const { record } = await (await f.call("POST", "", input)).json();
    expect(
      (
        await f.call("DELETE", "/" + record.id, undefined, f.owner, {
          "if-match": '"1"',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await f.call("POST", "", { ...input, usageQuantity: 81 }, f.owner, {
          "idempotency-key": "second",
        })
      ).status,
    ).toBe(409);
  } finally {
    f.close();
  }
});
it("passes only the configured customer, rejects a foreign hosted session and never hits Stripe", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ url: "https://checkout.stripe.com/pay/session" }),
    )
    .mockResolvedValueOnce(
      Response.json({ url: "https://billing.stripe.com/p/session" }),
    )
    .mockResolvedValueOnce(Response.json({ url: "https://wrong.invalid/p" }))
    .mockRejectedValue(Error("unavailable"));
  const f = await openFixture(
    (db) => createF20Module(db, config, send),
    ":memory:",
  );
  try {
    expect(
      (await f.call("POST", "/checkout", { customer: "cus_other" })).status,
    ).toBe(400);
    expect((await f.call("POST", "/checkout", {})).status).toBe(200);
    expect((await f.call("POST", "/portal", {})).status).toBe(200);
    expect((await f.call("POST", "/portal", {})).status).toBe(503);
    expect((await f.call("POST", "/portal", {})).status).toBe(503);
    expect(String(send.mock.calls[0][1]?.body)).toContain("customer=cus_one");
    expect(send.mock.calls).toHaveLength(4);
  } finally {
    f.close();
  }
});
