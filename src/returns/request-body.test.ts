// What a customer may put in a return request (VRET finding HIGH 2). The merchant-only money fields (restocking fee, return shipping fee,
// an exchange discount) and the request date are refused for the customer portal, whichever route carries the body.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { UserError } from "../admin/input.ts";
import { parseMoneySpec, parseRequestBody, resolveMoneySpec } from "./store.ts";

const ORDER = "0190a000-0000-7000-8000-000000000001";
const LINE = "0190a000-0000-7000-8000-0000000000a1";
const VARIANT = "0190a000-0000-7000-8000-0000000000b1";
const line = (extra: Record<string, unknown> = {}) => ({ lineItemId: LINE, quantity: 1, returnReason: "UNWANTED", customerNote: "too big", ...extra });
const parse = (body: Record<string, unknown>, source: "customer_portal" | "admin") => parseRequestBody(ORDER, body, { allowIgnorePolicy: source === "admin", source });
const refused = (body: Record<string, unknown>, field: string) => {
  assert.throws(() => parse(body, "customer_portal"), (error: unknown) => {
    assert.ok(error instanceof UserError, "a customer's mistake is a UserError");
    assert.equal(error.status, 400);
    assert.deepEqual(error.field, field.split(/[.[\]]+/).filter(Boolean));
    return true;
  });
};

describe("a customer's return request carries only what Shopify's RequestedLineItemInput has", () => {
  test("lineItemId, quantity, reason and note on a line, and variant and quantity on an exchange line, are read", () => {
    const plan = parse({ returnLineItems: [line()], exchangeLineItems: [{ variantId: VARIANT, quantity: 1 }], note: "swap please" }, "customer_portal");
    assert.equal(plan.source, "customer_portal");
    assert.equal(plan.lines[0].restockingFeePercent, undefined, "the shop's policy sets the fee, not the customer");
    assert.equal(plan.returnShippingFee, undefined, "the shop's policy sets the shipping fee");
    assert.equal(plan.exchangeLineItems?.[0].appliedDiscount, null);
    assert.equal(plan.note, "swap please");
  });

  test("a restocking fee on a line is refused, even a fee of 0 percent", () => {
    refused({ returnLineItems: [line({ restockingFee: { percentage: 0 } })] }, "returnLineItems[0].restockingFee");
  });

  test("a discount on an exchange line is refused, even a full one", () => {
    refused(
      { returnLineItems: [line()], exchangeLineItems: [{ variantId: VARIANT, quantity: 1, appliedDiscount: { description: "mine", value: { percentage: 100 } } }] },
      "exchangeLineItems[0].appliedDiscount",
    );
  });

  test("a return shipping fee is refused, even null (no fee) and 0", () => {
    refused({ returnLineItems: [line()], returnShippingFee: null }, "returnShippingFee");
    refused({ returnLineItems: [line()], returnShippingFee: { amountMinor: 0 } }, "returnShippingFee");
  });

  test("a request date and a policy override are refused", () => {
    refused({ returnLineItems: [line()], requestedAt: "2020-01-01T00:00:00Z" }, "requestedAt");
    refused({ returnLineItems: [line()], ignorePolicy: true }, "ignorePolicy");
  });

  test("any other key on a line or an exchange line is refused", () => {
    refused({ returnLineItems: [line({ restockedQuantity: 1 })] }, "returnLineItems[0].restockedQuantity");
    refused({ returnLineItems: [line()], exchangeLineItems: [{ variantId: VARIANT, quantity: 1, unitPriceMinor: 1 }] }, "exchangeLineItems[0].unitPriceMinor");
  });

  test("the merchant keeps every one of these fields", () => {
    const plan = parse({
      returnLineItems: [line({ restockingFee: { percentage: 0 } })],
      exchangeLineItems: [{ variantId: VARIANT, quantity: 1, appliedDiscount: { value: { percentage: 50 } } }],
      returnShippingFee: null, requestedAt: "2026-01-02T00:00:00Z", ignorePolicy: true,
    }, "admin");
    assert.equal(plan.lines[0].restockingFeePercent, 0);
    assert.equal(plan.returnShippingFee, null);
    assert.equal(plan.exchangeLineItems?.[0].appliedDiscount?.percentage, 50);
    assert.equal(plan.requestedAt, "2026-01-02T00:00:00.000Z");
    assert.equal(plan.ignorePolicy, true);
  });
});

describe("a money amount with more fraction digits than the currency has is refused, not rounded (VRET LOW 11)", () => {
  const minor = (amount: string | number, currency: string) => resolveMoneySpec(parseMoneySpec({ amount }, "returnShippingFee"), currency, "returnShippingFee");
  const refusedAmount = (amount: string | number, currency: string) => assert.throws(() => minor(amount, currency), (error: unknown) => {
    assert.ok(error instanceof UserError);
    assert.equal(error.status, 400);
    assert.deepEqual(error.field, ["returnShippingFee"]);
    return true;
  });

  test("a zero-decimal currency takes whole units only", () => {
    assert.equal(minor("500", "JPY"), 500n);
    assert.equal(minor(500, "JPY"), 500n);
    assert.equal(minor("500.0", "JPY"), 500n, "a fraction of zero is no fraction");
    refusedAmount("500.5", "JPY");
    refusedAmount("500.49", "JPY");
    refusedAmount(0.5, "JPY");
  });

  test("a two-decimal currency takes at most cents, and was cutting the rest off", () => {
    assert.equal(minor("10", "CAD"), 1000n);
    assert.equal(minor("10.5", "CAD"), 1050n);
    assert.equal(minor("10.50", "CAD"), 1050n);
    assert.equal(minor("10.500", "CAD"), 1050n, "trailing zeros are not a fraction");
    refusedAmount("10.005", "CAD");
    refusedAmount("10.999", "CAD");
  });
});
