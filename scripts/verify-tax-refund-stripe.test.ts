import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { FakeStripe, testDatabase } from "../src/checkout/test-support.ts";
import { StubTaxRegistrations } from "../src/tax/registrations.ts";
import { runTaxRefundVerification } from "./verify-tax-refund-stripe.ts";

describe("verify-tax-refund-stripe", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;

  before(async () => {
    t = await testDatabase("vtrs");
  });

  after(async () => {
    await t.drop();
  });

  test("verifies tax calculation, sale recording, idempotent partial reversal, negative reversed tax, and cleanup", async () => {
    const stripe = new FakeStripe();
    stripe.taxAmount = 195;
    const taxRegistrations = new StubTaxRegistrations({
      origin: {
        country: "US",
        line1: "548 Market St",
        line2: null,
        city: "San Francisco",
        state: "CA",
        postalCode: "94104",
      },
      registrations: [
        {
          id: "taxreg_stub_1",
          country: "US",
          state: "CA",
          type: "state_sales_tax",
          status: "active",
          activeFrom: 1_700_000_000,
          expiresAt: null,
          livemode: false,
        },
      ],
    });

    const result = await runTaxRefundVerification({
      db: t.db,
      stripe,
      taxRegistrations,
      orgId: randomUUID(),
    });

    assert.equal(result.passed, true, JSON.stringify(result.checks, null, 2));
    assert.ok(result.checks.length >= 6, `expected at least 6 checks, got ${result.checks.length}`);
    assert.ok(result.checks.every((c) => c.ok));

    // Only one sale and one reversal were recorded even though reverseTax was invoked twice with the same key.
    assert.equal(stripe.taxSales.size, 1);
    assert.equal(stripe.taxReversals.length, 1);

    const reversal = await stripe.retrieveTaxTransactionLines(stripe.taxReversals[0].id);
    assert.equal(reversal.type, "reversal");
    assert.equal(reversal.originalTransaction, stripe.taxReversals[0].transaction);
    const reversedTax = reversal.lineItems.reduce((sum, l) => sum + l.amountTax, 0) + (reversal.shippingAmountTax ?? 0);
    assert.ok(reversedTax < 0, `expected negative reversed tax, got ${reversedTax}`);

    // Cleanup expired the created Checkout Session and deleted the single-use coupon.
    assert.equal(stripe.sessions.size, 1);
    for (const session of stripe.sessions.values()) {
      assert.equal(session.status, "expired");
    }
    assert.equal(stripe.deletedCoupons.length, 1);
  });

  test("reports failure when tax origin is inactive or calculated tax is zero, and still cleans up", async () => {
    const stripe = new FakeStripe();
    stripe.taxAmount = 0;
    const taxRegistrations = new StubTaxRegistrations();

    const result = await runTaxRefundVerification({
      db: t.db,
      stripe,
      taxRegistrations,
      orgId: randomUUID(),
    });

    assert.equal(result.passed, false);
    assert.equal(result.checks.find((c) => c.name === "tax origin is active")?.ok, false);
    assert.equal(result.checks.find((c) => c.name === "at least one active tax registration")?.ok, false);
    assert.equal(result.checks.find((c) => c.name === "checkout calculated tax via standalone calculation")?.ok, false);

    // Cleanup still ran in finally.
    assert.equal(stripe.sessions.size, 1);
    for (const session of stripe.sessions.values()) {
      assert.equal(session.status, "expired");
    }
    assert.equal(stripe.deletedCoupons.length, 1);
  });
});
