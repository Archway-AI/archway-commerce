// The tax quote: what Stripe Tax says an order's lines, shipping and address owe, and nothing when the shop does not calculate tax.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { FakeStripe } from "../checkout/test-support.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { TaxError, addressOf, quoteTax } from "./quote.ts";
import type { TaxQuoteInput } from "./quote.ts";

const input = (over: Partial<TaxQuoteInput> = {}): TaxQuoteInput => ({
  scope: "edit-1", currency: "CAD", shippingMinor: 500n, exempt: false,
  lines: [{ reference: "a", quantity: 2, amountMinor: 4000n }, { reference: "b", quantity: 1, amountMinor: 1000n }],
  address: { country: "CA", state: "ON", postalCode: "M5V 2T6", city: "Toronto", line1: "1 King St", line2: null },
  ...over,
});
const port = (stripe: FakeStripe) => stripe as unknown as StripePort;

describe("quoteTax", () => {
  test("a shop that does not calculate tax owes none, and Stripe is not asked", async () => {
    const stripe = new FakeStripe();
    stripe.taxRateBps = 1300;
    assert.deepEqual(await quoteTax("none", port(stripe), input()), { taxMinor: 0n, calculationId: null });
    assert.equal(stripe.taxCalls.length, 0);
  });

  test("a tax-exempt buyer, or nothing to tax, owes none, and Stripe is not asked", async () => {
    const stripe = new FakeStripe();
    stripe.taxRateBps = 1300;
    assert.deepEqual(await quoteTax("stripe_tax", port(stripe), input({ exempt: true })), { taxMinor: 0n, calculationId: null });
    assert.deepEqual(await quoteTax("stripe_tax", port(stripe), input({ lines: [], shippingMinor: 0n })), { taxMinor: 0n, calculationId: null });
    assert.equal(stripe.taxCalls.length, 0);
  });

  test("with Stripe Tax the tax is what Stripe adds to the lines and shipping, quoted tax-exclusive at the ship-to address", async () => {
    const stripe = new FakeStripe();
    stripe.taxRateBps = 1300;
    const quote = await quoteTax("stripe_tax", port(stripe), input());
    assert.equal(quote.taxMinor, 715n); // 13% of (5000 + 500 shipping)
    assert.match(quote.calculationId!, /^taxcalc_taxcalc-/);
    const call = stripe.taxCalls[0];
    assert.equal(call.currency, "cad");
    assert.deepEqual(call.line_items!.map((l) => [l.reference, l.quantity, l.amount, l.tax_behavior]), [["a", 2, 4000, "exclusive"], ["b", 1, 1000, "exclusive"]]);
    assert.deepEqual(call.shipping_cost, { amount: 500, tax_behavior: "exclusive" });
    assert.deepEqual(call.customer_details, { address_source: "shipping", address: { country: "CA", state: "ON", postal_code: "M5V 2T6", city: "Toronto", line1: "1 King St" } });
  });

  test("the idempotency key follows what is asked: the same quote repeats it, a changed line changes it", async () => {
    const stripe = new FakeStripe();
    stripe.taxRateBps = 1300;
    const a = await quoteTax("stripe_tax", port(stripe), input());
    const again = await quoteTax("stripe_tax", port(stripe), input());
    assert.equal(again.calculationId, a.calculationId);
    const changed = await quoteTax("stripe_tax", port(stripe), input({ lines: [{ reference: "a", quantity: 3, amountMinor: 6000n }] }));
    assert.notEqual(changed.calculationId, a.calculationId);
    const other = await quoteTax("stripe_tax", port(stripe), input({ scope: "edit-2" }));
    assert.notEqual(other.calculationId, a.calculationId);
  });

  test("a quote that cannot be made says why, and is never zero", async () => {
    const stripe = new FakeStripe();
    await assert.rejects(quoteTax("stripe_tax", port(stripe), input({ address: null })), (e: unknown) => e instanceof TaxError && e.code === "NO_ADDRESS");
    await assert.rejects(quoteTax("stripe_tax", undefined, input()), (e: unknown) => e instanceof TaxError && e.code === "NO_STRIPE");
    stripe.failCalculateTax = true;
    await assert.rejects(quoteTax("stripe_tax", port(stripe), input()), (e: unknown) => e instanceof TaxError && e.code === "STRIPE" && /stripe tax is down/.test(e.message));
  });
});

describe("addressOf", () => {
  test("reads the order's Stripe-shaped address and Shopify's MailingAddressInput, and nothing else", () => {
    assert.deepEqual(addressOf({ name: "A B", address: { country: "CA", state: "ON", city: "Toronto", postal_code: "M5V", line1: "1 King", line2: null } }), { country: "CA", state: "ON", postalCode: "M5V", city: "Toronto", line1: "1 King", line2: null });
    assert.deepEqual(addressOf({ address1: "1 King", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V" }), { country: "CA", state: "ON", postalCode: "M5V", city: "Toronto", line1: "1 King", line2: null });
    assert.equal(addressOf(null), null);
    assert.equal(addressOf({ city: "Toronto" }), null);
  });
});
