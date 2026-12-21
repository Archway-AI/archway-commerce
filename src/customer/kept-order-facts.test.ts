// The allow-list a redaction applies to an order's history and attributes: a known key is kept only with a value of its own shape.
import assert from "node:assert/strict";
import { test } from "node:test";
import { keptAttributes, keptHistory } from "./kept-order-facts.ts";

const LINE = "01890000-0000-7000-8000-000000000001";
/** The stored rows of the order: one refund and one line. */
const ROWS = { refundIds: new Set(["shopify:refund:1"]), lineIds: new Set([LINE]) };

test("words where a money fact belongs are removed, as an unknown key is", () => {
  const words = "Ada Lovelace";
  assert.deepEqual(keptHistory({
    subtotalMinor: words, retainedReturnFeesMinor: -1, outstandingMinor: 1.5, taxesIncluded: words, lineDiscountsOwn: words, financialStatus: words,
    sourceName: words, taxLines: words, shippingLines: words, lineItems: words, refunds: words, statedBeyondPaid: words,
    shippingDiscountMinor: -1, currentTotalDeltaMinor: Number.MAX_SAFE_INTEGER + 1, refundExcessMinor: words, fulfillmentStatus: words,
    presentmentCurrency: "ADA", presentmentTotalMinor: words, currentTotalMinor: -1,
  }, ROWS), {});
});

test("erasure keeps validated freight, current total and buyer-currency facts without free text", () => {
  const facts = {
    shippingDiscountMinor: 900, currentTotalDeltaMinor: -2, currentTotalMinor: 0, fulfillmentStatus: "FULFILLED",
    presentmentCurrency: "GBP", presentmentTotalMinor: 400, refundExcessMinor: { "shopify:refund:1": 2 },
    refunds: [{ sourceId: "1", amountMinor: 502, presentmentCurrency: "GBP", presentmentAmountMinor: 400 }],
    lineItems: [{ discountMinor: 900, quantity: 1 }],
  };
  assert.deepEqual(keptHistory({
    ...facts, refundExcessMinor: { ...facts.refundExcessMinor, "shopify:refund:Ada": 1 },
    refunds: [{ ...facts.refunds[0], note: "Ada" }], lineItems: [{ ...facts.lineItems[0], sourceId: "Ada" }],
  }, ROWS), facts);
  assert.deepEqual(keptHistory({
    refundExcessMinor: { "shopify:refund:1": -1 }, currentTotalDeltaMinor: "Ada",
    refunds: [{ sourceId: "1", amountMinor: 5, presentmentCurrency: "Ada", presentmentAmountMinor: 1.2 }],
  }, ROWS), { refundExcessMinor: {}, refunds: [{ sourceId: "1", amountMinor: 5 }] });
});

test("only complete foreign-currency captures survive, without payment identifiers", () => {
  const payment = { kind: "CAPTURE", status: "SUCCESS", currency: "USD", amountMinor: 10, presentmentCurrency: "GBP", presentmentAmountMinor: 8 };
  const personal = { ...payment, sourceId: "Ada", gateway: "Ada", paymentId: "Ada" };
  assert.deepEqual(keptHistory({ transactions: [personal, { ...personal, status: "Ada" }] }, ROWS),
    { transactions: [{ ...payment, sourceId: "capture-1" }] });
  assert.deepEqual(keptHistory({ transactions: [personal, { ...personal, presentmentAmountMinor: "Ada" }] }, ROWS), {});
});

test("a refund id or line id stays only when a stored row of the order holds it", () => {
  assert.deepEqual(keptHistory({
    refunds: [{ sourceId: "1", amountMinor: 5 }, { sourceId: "Ada Lovelace", amountMinor: 5 }, { sourceId: "shopify:refund:1", amountMinor: 5 }],
    statedBeyondPaid: {
      "shopify:refund:1": { shipping: 2, tax: "Ada", lines: { [LINE]: 3, "01890000-0000-7000-8000-000000000002": 4, "Ada Lovelace": 5 } },
      "shopify:refund:Ada Lovelace": { shipping: 2, tax: 1, lines: {} }, "shopify:refund:12": { shipping: 2, tax: 1, lines: {} },
    },
  }, ROWS), {
    refunds: [{ sourceId: "1", amountMinor: 5 }],
    statedBeyondPaid: { "shopify:refund:1": { shipping: 2, lines: { [LINE]: 3 } } },
  });
});

test("an entry without the values its readers need is removed whole", () => {
  const words = "Ada Lovelace";
  const junk = [{ title: words, amountMinor: words, priceMinor: words }, { title: words }, words, [words], null];
  const refundLine = { lineIndex: 0, quantity: 1, subtotalMinor: 2, taxMinor: 0 };
  assert.deepEqual(keptHistory({
    taxLines: [{ title: words, rate: words, amountMinor: 4 }, ...junk],
    shippingLines: [{ title: words, priceMinor: 6, discountedPriceMinor: words, taxLines: junk }, ...junk],
    refunds: [
      { sourceId: "1", amountMinor: 5, createdAt: `${words} 2025`, lineItems: [{ ...refundLine, restockType: words }, { lineIndex: 0 }, { ...refundLine, quantity: words }, ...junk] },
      { sourceId: "1" }, { amountMinor: 5 }, ...junk,
    ],
    // Read by position: every entry keeps its place, and nothing in it is needed.
    lineItems: [words, { taxLines: [{ amountMinor: 4 }, ...junk] }],
  }, ROWS), {
    taxLines: [{ title: "Tax", amountMinor: 4 }],
    shippingLines: [{ title: "Shipping", priceMinor: 6 }],
    refunds: [{ sourceId: "1", amountMinor: 5, lineItems: [refundLine] }],
    lineItems: [{}, { taxLines: [{ title: "Tax", amountMinor: 4 }] }],
  });
});

test("a list with no entry left goes too, so its reader falls back as it does with no list; an empty list stays", () => {
  const junk = [{ title: "Ada Lovelace" }, "Ada Lovelace"];
  assert.deepEqual(keptHistory({ taxLines: junk, shippingLines: junk, refunds: junk }, ROWS), {});
  assert.deepEqual(keptHistory({ taxLines: [], shippingLines: [], refunds: [] }, ROWS), { taxLines: [], shippingLines: [], refunds: [] });
});

test("a native order's empty history stays empty, and only the exact tax attribute stays", () => {
  assert.equal(keptHistory(null, ROWS), null);
  assert.deepEqual(keptAttributes([{ key: "taxes_included", value: "true", by: "Ada" }, { key: "taxes_included", value: "Ada" }, { key: "Taxes_Included", value: "true" }, null]),
    [{ key: "taxes_included", value: "true" }]);
  assert.deepEqual(keptAttributes(null), []);
});
