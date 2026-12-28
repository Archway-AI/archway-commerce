import assert from "node:assert/strict";
import test from "node:test";
import { portalFormHtml } from "./returns-portal.ts";

test("the return form estimates all remaining eligible items after fees, without promising a refund", () => {
  const item = { id: "one", productTitle: "Bag", unitPriceMinor: 1000n, quantity: 3, editedQuantity: null,
    discountMinor: 0n, editDiscountMinor: 0n, taxMinor: 300n };
  const html = portalFormHtml(...[
    { storefrontUrl: "/" }, { number: 1, currency: "USD" }, {
      lines: [item, { ...item, id: "two" }], existingReturns: [], exchangeOptions: [],
      policy: { returnWindowDays: 30, restockingFeePercent: 10, freeReturnShipping: false, returnShippingFeeMinor: 300n },
      eligibility: { eligible: true, lines: [
        { orderLineId: "one", returnable: true, quantity: 3, alreadyReturnedQuantity: 1, remainingQuantity: 2 },
        { orderLineId: "two", returnable: false, quantity: 3, remainingQuantity: 0 },
      ] },
    }, { actionUrl: "/return" },
  ] as unknown as Parameters<typeof portalFormHtml>);
  assert.match(html, /Estimated refund for all returnable items.*\$16\.80/);
  assert.match(html, /\.line-item p span[^}]*white-space: nowrap/);
  assert.match(html, /Submitting a request does not issue a refund/);
});
