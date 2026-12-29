import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { createHmac } from "node:crypto";
export function setup(env) {
  Object.assign(env, {
    STRIPE_CUSTOMERS: JSON.stringify({ "R36-F20": "cus_one", two: "cus_two" }),
    STRIPE_SECRET_KEY: "test-only",
    STRIPE_WEBHOOK_SECRET: randomBytes(32).toString("hex"),
    STRIPE_RETURN_URL: "https://return.invalid/app",
    STRIPE_PRO_PRICE: "price_pro",
  });
}
export const preload = "./scripts/ci/features-stripe.mjs";
export async function afterDelete({ key, origin, endpoint, env, page }) {
  const deliver = async (type, age) => {
    const t = Math.floor(Date.now() / 1000);
    const rawPayload = JSON.stringify({
      id: "evt_" + age,
      type,
      created: t - age,
      data: {
        object: {
          customer: "cus_one",
          id: "sub_example",
          lines: { data: [{ price: { id: "price_pro" } }] },
        },
      },
    });
    const digest = createHmac("sha256", env.STRIPE_WEBHOOK_SECRET)
      .update(t + "." + rawPayload)
      .digest("hex");
    const response = await fetch(origin + endpoint + "/webhook", {
      method: "POST",
      headers: { "x-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({
        rawPayload,
        signatureHeader: "t=" + t + ",v1=" + digest,
      }),
    });
    assert.equal(response.status, 200);
  };
  await page.getByRole("button", { name: "Upgrade" }).click();
  await expect(
    page.getByRole("link", { name: "Continue securely" }),
  ).toHaveAttribute("href", "https://checkout.stripe.com/test");
  await deliver("invoice.paid", 2);
  const check = page.getByRole("button", { name: "Check quota" });
  await check.click();
  await expect(page.getByLabel("Last result")).toContainText("10000");
  await page.getByRole("button", { name: "Manage or cancel" }).click();
  await expect(
    page.getByRole("link", { name: "Continue securely" }),
  ).toHaveAttribute("href", "https://billing.stripe.com/test");
  await deliver("customer.subscription.deleted", 1);
  await check.click();
  await expect(page.getByLabel("Last result")).toContainText("canceled");
}
