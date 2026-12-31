import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  applyQuoteResponse,
  canConfirmRefund,
  isQuoteFresh,
  refundAmountInput,
  excessRefundNotice,
  refundBody,
  refundCards,
  restockLock,
  type RefundFormLine,
  type RefundQuoteState,
} from "../../src/lib/refund-form.ts";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/orders/ord-1/refund",
  useSearchParams: () => new URLSearchParams(),
}));

import { RefundOrder } from "../../src/app/(admin)/orders/[id]/refund/refund-order.tsx";

it("sends the chosen location only for refunded items that are returned to stock", () => {
  const body = refundBody({
    picks: [
      { lineId: "shipped", quantity: 1, status: "fulfilled", restock: true },
      { lineId: "cancelled", quantity: 1, status: "unfulfilled", restock: true },
      { lineId: "no-stock", quantity: 1, status: "fulfilled", restock: false },
    ],
    restockLocationId: "warehouse-2",
    shippingMinor: 0, reason: "", notify: false, transactions: [],
  });
  expect(body.refundLineItems).toEqual([
    { lineItemId: "shipped", quantity: 1, restockType: "RETURN", locationId: "warehouse-2" },
    { lineItemId: "cancelled", quantity: 1, restockType: "CANCEL" },
    { lineItemId: "no-stock", quantity: 1, restockType: "NO_RESTOCK" },
  ]);
});

// The refund page shows items grouped by fulfillment status, a "0 / max" quantity per line, a Refund shipping
// card, a staff-only reason, and a refund amount per gateway. The engine takes Shopify's RefundInput: refundLineItems, shipping, transactions, note.
const line = (over: Partial<RefundFormLine>): RefundFormLine => ({
  id: "l1", productTitle: "Tee", variantTitle: "M", sku: null, quantity: 3, fulfilledQuantity: 0, refundedQuantity: 0, unitPriceMinor: "1000", discountMinor: "0", ...over,
});

it("omits exchange replacements that the refund API cannot refund", () => {
  const cards = refundCards([line({ id: "purchase" }), line({ id: "replacement", addedByReturn: "exchange" })]);
  expect(cards.flatMap((card) => card.lines.map((item) => item.id))).toEqual(["purchase"]);
});

describe("refund page cards", () => {
  it("groups lines by fulfillment status and offers only what is still refundable", () => {
    const cards = refundCards([line({ id: "u" }), line({ id: "f", fulfilledQuantity: 2 }), line({ id: "done", refundedQuantity: 3 })]);
    expect(cards.map((c) => [c.status, c.lines.map((l) => [l.id, l.max])])).toEqual([["unfulfilled", [["u", 3]]], ["fulfilled", [["f", 3]]]]);
  });
});

describe("refund request body", () => {
  it("sends each picked line with its card's restock type, the shipping amount and one transaction per gateway", () => {
    const body = refundBody({
      picks: [{ lineId: "u", quantity: 1, status: "unfulfilled", restock: true }, { lineId: "f", quantity: 2, status: "fulfilled", restock: false }, { lineId: "z", quantity: 0, status: "unfulfilled", restock: true }],
      shippingMinor: 500, reason: " damaged ", notify: true,
      transactions: [{ gateway: "gift_card", amountMinor: 700 }, { gateway: "stripe", amountMinor: 2000 }, { gateway: "stripe", amountMinor: 0 }],
    });
    expect(body).toEqual({
      refundLineItems: [{ lineItemId: "u", quantity: 1, restockType: "CANCEL" }, { lineItemId: "f", quantity: 2, restockType: "NO_RESTOCK" }],
      shipping: { amountMinor: 500 },
      transactions: [{ kind: "REFUND", gateway: "gift_card", amountMinor: 700 }, { kind: "REFUND", gateway: "stripe", amountMinor: 2000 }],
      note: "damaged", notify: true,
    });
  });

  it("restocks a fulfilled unit as a return, and an amount-only refund needs a reason", () => {
    expect(refundBody({ picks: [{ lineId: "f", quantity: 1, status: "fulfilled", restock: true }], shippingMinor: 0, reason: "", notify: false, transactions: [] }).refundLineItems)
      .toEqual([{ lineItemId: "f", quantity: 1, restockType: "RETURN" }]);
    expect(() => refundBody({ picks: [], shippingMinor: 0, reason: " ", notify: false, transactions: [{ gateway: "stripe", amountMinor: 300 }] })).toThrow(/reason/);
    expect(refundBody({ picks: [], shippingMinor: 0, reason: "goodwill", notify: false, transactions: [{ gateway: "stripe", amountMinor: 300 }] }))
      .toEqual({ transactions: [{ kind: "REFUND", gateway: "stripe", amountMinor: 300 }], note: "goodwill", notify: false });
    expect(refundBody({ picks: [], shippingMinor: 0, reason: "goodwill", notify: false, transactions: [{ gateway: "", amountMinor: 300 }] }).transactions)
      .toEqual([{ kind: "REFUND", amountMinor: 300 }]);
  });
});

it("hides stale amounts and preserves the merchant's edits when a quote arrives", () => {
  expect(refundAmountInput("0.00", undefined, false)).toBe("");
  expect(refundAmountInput("0.00", undefined, true)).toBe("0.00");
  expect(refundAmountInput("10.00", "8.42", false)).toBe("8.42");
  expect(refundAmountInput("10.00", "8.42", true)).toBe("8.42");
  expect(refundAmountInput("10.00", "", true)).toBe("");
});

describe("refund quote freshness guard", () => {
  const keyA = JSON.stringify([[["l1", 1]], null]);
  const keyB = JSON.stringify([[["l1", 2]], null]);

  it("blocks confirmation while quote is in flight, stale after input change, or failed", () => {
    const loading: RefundQuoteState = { status: "loading", key: keyA, nonce: 1 };
    expect(isQuoteFresh(loading, keyA)).toBe(false);
    expect(canConfirmRefund({ busy: false, totalMinor: 2500, over: false, unsettled: false, quote: loading, currentKey: keyA })).toBe(false);

    const readyA: RefundQuoteState = { status: "ready", key: keyA, nonce: 1 };
    expect(isQuoteFresh(readyA, keyA)).toBe(true);
    expect(canConfirmRefund({ busy: false, totalMinor: 2500, over: false, unsettled: false, quote: readyA, currentKey: keyA })).toBe(true);

    // Selection changed to keyB before new quote settles -> immediately stale, Confirm blocked
    expect(isQuoteFresh(readyA, keyB)).toBe(false);
    expect(canConfirmRefund({ busy: false, totalMinor: 2500, over: false, unsettled: false, quote: readyA, currentKey: keyB })).toBe(false);

    // Quote failed -> Confirm blocked even if prior totalMinor > 0
    const failed: RefundQuoteState = { status: "error", key: keyB, nonce: 2, message: "Timeout" };
    expect(isQuoteFresh(failed, keyB)).toBe(false);
    expect(canConfirmRefund({ busy: false, totalMinor: 2500, over: false, unsettled: false, quote: failed, currentKey: keyB })).toBe(false);
  });

  it("ignores out-of-order stale quote responses whose nonce does not match the active request", () => {
    const current: RefundQuoteState = { status: "loading", key: keyB, nonce: 2 };
    const ignored = applyQuoteResponse(current, {
      activeNonce: 2,
      responseNonce: 1,
      key: keyA,
      ok: true,
    });
    expect(ignored).toBe(current);

    const accepted = applyQuoteResponse(current, {
      activeNonce: 2,
      responseNonce: 2,
      key: keyB,
      ok: true,
    });
    expect(accepted).toEqual({ status: "ready", key: keyB, nonce: 2 });

    const errored = applyQuoteResponse(current, {
      activeNonce: 2,
      responseNonce: 2,
      key: keyB,
      ok: false,
      error: "Quote service unavailable",
    });
    expect(errored).toEqual({ status: "error", key: keyB, nonce: 2, message: "Quote service unavailable" });
  });

  it("renders recalculating state and disabled Refund CTA while the initial quote has not settled", () => {
    const html = renderToStaticMarkup(
      createElement(RefundOrder, {
        orderId: "ord-1",
        orderNumber: 1001,
        currency: "USD",
        email: "buyer@example.com",
        refundableMinor: 2500,
        lines: [line({ id: "l1", quantity: 1 })],
        locations: [],
      }),
    );
    expect(html).toContain('data-testid="refund-recalculating"');
    expect(html).toContain("Recalculating");
  });
});

// Pilot QA, order #1014: refunding a cancelled order with Restock items left on failed with the engine's raw "is cancelled: cannot CANCEL-restock".
describe("restock on a cancelled order", () => {
  const props = (cancelled?: boolean) => ({
    orderId: "ord-1", orderNumber: 1014, currency: "USD", email: "buyer@example.com", refundableMinor: 2500, locations: [],
    lines: [line({ id: "u", quantity: 1 }), line({ id: "f", quantity: 1, fulfilledQuantity: 1 })], ...(cancelled === undefined ? {} : { cancelled }),
  });
  const restockBox = (html: string, title: string) => {
    const card = html.slice(html.indexOf(`>${title}<`));
    return card.slice(card.indexOf('<input type="checkbox"'), card.indexOf(">", card.indexOf('<input type="checkbox"')) + 1);
  };

  it("locks only the unshipped items of a cancelled order, so a return of shipped items can still restock", () => {
    expect(restockLock("unfulfilled", true)).toBe("Cancelled orders were already restocked.");
    expect(restockLock("fulfilled", true)).toBeNull();
    expect(restockLock("unfulfilled", false)).toBeNull();
  });

  it("renders the Unfulfilled card's Restock items unchecked and disabled, with the reason, on a cancelled order", () => {
    const html = renderToStaticMarkup(createElement(RefundOrder, props(true)));
    const box = restockBox(html, "Unfulfilled");
    expect(box).toContain("disabled");
    expect(box).not.toContain("checked");
    expect(html).toContain("Cancelled orders were already restocked.");
    const shipped = restockBox(html, "Fulfilled");
    expect(shipped).toContain("checked");
    expect(shipped).not.toContain("disabled");
  });

  it("keeps Restock items checked and enabled on an order that is not cancelled", () => {
    for (const html of [renderToStaticMarkup(createElement(RefundOrder, props())), renderToStaticMarkup(createElement(RefundOrder, props(false)))]) {
      for (const title of ["Unfulfilled", "Fulfilled"]) {
        const box = restockBox(html, title);
        expect(box).toContain("checked");
        expect(box).not.toContain("disabled");
      }
      expect(html).toContain("locations that reserved these items");
      expect(html).toContain("Refund to");
      expect(html).not.toContain("already restocked");
    }
  });

  it("never sends a CANCEL restock for a cancelled order's unshipped items", () => {
    const body = refundBody({
      picks: [{ lineId: "u", quantity: 1, status: "unfulfilled", restock: !restockLock("unfulfilled", true) }],
      shippingMinor: 0, reason: "", notify: false, transactions: [],
    });
    expect(body.refundLineItems).toEqual([{ lineItemId: "u", quantity: 1, restockType: "NO_RESTOCK" }]);
  });
});

it("compares the draft only with a current quote", () => {
  const money = (minor: number) => "$" + (minor / 100).toFixed(2);
  expect(excessRefundNotice(5000, 3000, money)).toBe("$50.00 is more than the selected items, $30.00.");
  expect(excessRefundNotice(2000, 0, money, false)).toBe("$20.00 refund without selected items or shipping.");
  expect(excessRefundNotice(2000, 0, money, true)).toContain("more than");
  expect(excessRefundNotice(5000, null, money)).toBeNull();
  expect(excessRefundNotice(3000, 3000, money)).toBeNull();
  expect(excessRefundNotice(2000, 3000, money)).toBeNull();
});
