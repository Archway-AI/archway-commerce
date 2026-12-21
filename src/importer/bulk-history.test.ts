import assert from "node:assert/strict";
import { test } from "node:test";
import { readBulkJsonl } from "./bulk.ts";
import { orderImportInput } from "./input.ts";
import { emptyDrafts } from "./model.ts";

const money = (amount: string, yen?: string) => ({
  shopMoney: { amount, currencyCode: "USD" },
  ...(yen ? { presentmentMoney: { amount: yen, currencyCode: "JPY" } } : {}),
});
function readOrder(fields: Record<string, unknown>) {
  const drafts = emptyDrafts();
  readBulkJsonl(JSON.stringify({
    id: "gid://shopify/Order/1", processedAt: "2026-10-01T00:00:00Z", totalPriceSet: money("51.68"),
    lineItems: [{ title: "Book", quantity: 1, originalUnitPriceSet: money("51.68") }], ...fields,
  }), "USD", drafts);
  assert.deepEqual(drafts.errors, []);
  return orderImportInput(JSON.parse(JSON.stringify(drafts.orders[0].body)));
}

test("bulk keeps the original and discounted shipping prices distinct from the merchandise discount", () => {
  const order = readOrder({
    totalPriceSet: money("0"), subtotalPriceSet: money("0"), totalShippingPriceSet: money("29.99"), totalDiscountsSet: money("81.67"),
    shippingLines: { nodes: [{ title: "Express", originalPriceSet: money("29.99"), discountedPriceSet: money("0") }] },
    lineItems: [{ title: "Book", quantity: 1, originalUnitPriceSet: money("51.68"), discountAllocations: [{ allocatedAmountSet: money("51.68") }] }],
  });
  assert.deepEqual([order.shippingMinor, order.shippingLines?.[0].discountedPriceMinor, order.discountMinor, order.lineItems[0].discountMinor],
    [2999n, 0n, 8167n, 5168n]);
});

test("bulk parses order, sale and refund presentment at the buyer currency precision", () => {
  const order = readOrder({
    totalPriceSet: money("51.68", "8000"),
    transactions: [{ id: "gid://shopify/OrderTransaction/2", kind: "SALE", status: "SUCCESS", amountSet: money("51.67", "8000") }],
    refunds: [{ id: "gid://shopify/Refund/3", totalRefundedSet: money("51.82", "8000") }],
  });
  assert.deepEqual([order.presentmentCurrency, order.presentmentTotalMinor], ["JPY", 8000n]);
  for (const row of [order.transactions![0], order.refunds![0]]) {
    assert.deepEqual([row.presentmentCurrency, row.presentmentAmountMinor], ["JPY", 8000n]);
  }
});

test("bulk preserves an explicit zero refund, even with zero shipping returned", () => {
  const order = readOrder({
    refunds: [{ id: "gid://shopify/Refund/3", totalRefundedSet: money("0"),
      refundShippingLines: { nodes: [{ subtotalAmountSet: money("0"), taxAmountSet: money("0") }] } }],
  });
  assert.deepEqual(order.refunds?.map((refund) => [refund.sourceId, refund.amountMinor, refund.shippingMinor]), [["3", 0n, 0n]]);
});

test("bulk distinguishes an explicit zero current total from an absent one", () => {
  assert.equal(readOrder({ currentTotalPriceSet: money("0") }).currentTotalMinor, 0n);
  assert.equal(readOrder({}).currentTotalMinor, undefined);
});
