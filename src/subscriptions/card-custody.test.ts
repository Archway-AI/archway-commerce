import assert from "node:assert/strict";
import { test } from "node:test";
import { stripePort } from "../checkout/stripe.ts";

test("the Stripe GET keeps only a card summary, treats absent and non-card methods as missing and propagates outages", async () => {
  const summary = {
    id: "pm_card", type: "card", customer: "cus_1", billing_details: { name: "A" },
    card: { brand: "visa", last4: "4242", exp_month: 6, exp_year: 2031 },
  };
  const stripe = stripePort("unused", { fetch: async (input, init) => {
    assert.equal(init?.method, "GET");
    switch (new URL(String(input)).pathname) {
      case "/v1/payment_methods/pm_none": return Response.json({ error: { message: "missing" } }, { status: 404 });
      case "/v1/payment_methods/pm_down": return Response.json({ error: { message: "outage" } }, { status: 500 });
      case "/v1/payment_methods/pm_other": return Response.json({ type: "us_bank_account" });
      case "/v1/payment_methods/pm_card": return Response.json({
        ...summary, customer: { id: "cus_1", email: "ignored@example.org" },
        card: { ...summary.card, fingerprint: "ignored" }, billing_details: { name: "A", phone: "ignored" },
      });
      default: throw new Error("unexpected request");
    }
  } });
  const read = (id: string) => stripe.retrievePaymentMethod!(id, { timeoutMs: 2000, retries: 0 });
  assert.deepEqual(await read("pm_card"), summary);
  assert.equal(await read("pm_other"), null);
  assert.equal(await read("pm_none"), null);
  await assert.rejects(read("pm_down"), /outage/);
});
