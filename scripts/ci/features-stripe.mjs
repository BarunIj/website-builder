import assert from "node:assert/strict";
// Loaded only by the child process in the browser fixture. Deny every other outgoing request.
globalThis.fetch = async (url, options) => {
  assert.equal(options.method, "POST");
  assert.equal(options.body.get("customer"), "cus_one");
  assert.equal(options.headers.Authorization, "Bearer test-only");
  if (url === "https://api.stripe.com/v1/checkout/sessions") {
    assert.equal(options.body.get("line_items[0][price]"), "price_pro");
    return Response.json({ url: "https://checkout.stripe.com/test" });
  }
  assert.equal(url, "https://api.stripe.com/v1/billing_portal/sessions");
  return Response.json({ url: "https://billing.stripe.com/test" });
};
