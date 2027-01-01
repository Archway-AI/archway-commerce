import { describe, expect, it } from "vitest";
import {
  buildRefundLineItems,
  buildSuggestBody,
  canConfirmRefund,
  maxSelectableForCardLine,
  refundBody,
  refundCards,
  refundSelectionKey,
  restockLock,
  type RefundFormLine,
  type RefundQuoteState,
} from "./refund-form.ts";

const makeLine = (over: Partial<RefundFormLine> = {}): RefundFormLine => ({
  id: "line-1",
  productTitle: "Canvas Tote",
  variantTitle: "Natural",
  sku: "TOTE-NAT",
  quantity: 3,
  fulfilledQuantity: 1,
  refundedQuantity: 0,
  refundableQuantity: 3,
  cancellableQuantity: 2,
  returnableQuantity: 1,
  unitPriceMinor: "2500",
  discountMinor: "0",
  ...over,
});

describe("partial-fulfillment refund cards and quote/submit parity", () => {
  it("splits 3 ordered / 1 shipped / 2 unshipped into Unfulfilled (max 2) and Fulfilled (max 1) with independent selection keys", () => {
    const cards = refundCards([makeLine()]);
    expect(cards.map((c) => ({
      status: c.status,
      lines: c.lines.map((l) => ({
        id: l.id,
        selectionKey: l.selectionKey,
        max: l.max,
        restockableMax: l.restockableMax,
        refundableMax: l.refundableMax,
      })),
    }))).toEqual([
      {
        status: "unfulfilled",
        lines: [{ id: "line-1", selectionKey: "unfulfilled:line-1", max: 2, restockableMax: 2, refundableMax: 3 }],
      },
      {
        status: "fulfilled",
        lines: [{ id: "line-1", selectionKey: "fulfilled:line-1", max: 1, restockableMax: 1, refundableMax: 3 }],
      },
    ]);
  });

  it("builds identical CANCEL qty 2 payload for both quote (/refunds/suggest) and submit (/refunds)", () => {
    const picks = [
      { lineId: "line-1", productTitle: "Canvas Tote", refundableMax: 3, quantity: 2, status: "unfulfilled" as const, restock: true },
      { lineId: "line-1", productTitle: "Canvas Tote", refundableMax: 3, quantity: 0, status: "fulfilled" as const, restock: true },
    ];
    const built = buildRefundLineItems(picks, "loc-west");
    expect(built).toEqual({
      ok: true,
      items: [{ lineItemId: "line-1", quantity: 2, restockType: "CANCEL" }],
      splitDispositionError: null,
    });

    const suggest = buildSuggestBody({ items: built.items, shippingMinor: null });
    const submit = refundBody({
      picks,
      restockLocationId: "loc-west",
      shippingMinor: 0,
      reason: "",
      notify: true,
      transactions: [{ gateway: "stripe", amountMinor: 5000 }],
    });

    expect(suggest.refundLineItems).toEqual([{ lineItemId: "line-1", quantity: 2, restockType: "CANCEL" }]);
    expect(submit.refundLineItems).toEqual(suggest.refundLineItems);
  });

  it("builds identical RETURN qty 1 + locationId payload for both quote and submit", () => {
    const picks = [
      { lineId: "line-1", productTitle: "Canvas Tote", refundableMax: 3, quantity: 0, status: "unfulfilled" as const, restock: true },
      { lineId: "line-1", productTitle: "Canvas Tote", refundableMax: 3, quantity: 1, status: "fulfilled" as const, restock: true },
    ];
    const built = buildRefundLineItems(picks, "loc-west");
    expect(built).toEqual({
      ok: true,
      items: [{ lineItemId: "line-1", quantity: 1, restockType: "RETURN", locationId: "loc-west" }],
      splitDispositionError: null,
    });

    const suggest = buildSuggestBody({ items: built.items, shippingMinor: 500 });
    const submit = refundBody({
      picks,
      restockLocationId: "loc-west",
      shippingMinor: 500,
      reason: "returned",
      notify: false,
      transactions: [{ gateway: "stripe", amountMinor: 3000 }],
    });

    expect(suggest.refundLineItems).toEqual([{ lineItemId: "line-1", quantity: 1, restockType: "RETURN", locationId: "loc-west" }]);
    expect(submit.refundLineItems).toEqual(suggest.refundLineItems);
  });

  it("blocks duplicate lineItemId with a clear splitDispositionError when both cards are picked and either side requests restocking", () => {
    const bothRestock = [
      { lineId: "line-1", productTitle: "Canvas Tote", refundableMax: 3, quantity: 2, status: "unfulfilled" as const, restock: true },
      { lineId: "line-1", productTitle: "Canvas Tote", refundableMax: 3, quantity: 1, status: "fulfilled" as const, restock: true },
    ];
    const resBoth = buildRefundLineItems(bothRestock, "loc-west");
    expect(resBoth.ok).toBe(false);
    expect(resBoth.items).toEqual([]);
    expect(resBoth.splitDispositionError).toContain("CANCEL");
    expect(resBoth.splitDispositionError).toContain("RETURN");
    expect(resBoth.splitDispositionError).toContain("NO_RESTOCK");
    expect(() =>
      refundBody({ picks: bothRestock, restockLocationId: "loc-west", shippingMinor: 0, reason: "", notify: false, transactions: [] }),
    ).toThrow(/separate refunds/);

    // Also blocks when only one side requests restock and the other is NO_RESTOCK
    const oneSideRestock = [
      { lineId: "line-1", productTitle: "Canvas Tote", refundableMax: 3, quantity: 2, status: "unfulfilled" as const, restock: true },
      { lineId: "line-1", productTitle: "Canvas Tote", refundableMax: 3, quantity: 1, status: "fulfilled" as const, restock: false },
    ];
    const resOne = buildRefundLineItems(oneSideRestock);
    expect(resOne.ok).toBe(false);
    expect(resOne.splitDispositionError).toBeTruthy();

    const readyQuote: RefundQuoteState = { status: "ready", key: "k", nonce: 1 };
    expect(
      canConfirmRefund({
        busy: false,
        totalMinor: 7500,
        over: false,
        unsettled: false,
        quote: readyQuote,
        currentKey: "k",
        splitDispositionError: resBoth.splitDispositionError,
      }),
    ).toBe(false);
  });

  it("combines unfulfilled + fulfilled picks into one NO_RESTOCK item with combined qty 3 when restock is unchecked on both", () => {
    const picks = [
      { lineId: "line-1", productTitle: "Canvas Tote", refundableMax: 3, quantity: 2, status: "unfulfilled" as const, restock: false },
      { lineId: "line-1", productTitle: "Canvas Tote", refundableMax: 3, quantity: 1, status: "fulfilled" as const, restock: false },
    ];
    const built = buildRefundLineItems(picks, "loc-west");
    expect(built).toEqual({
      ok: true,
      items: [{ lineItemId: "line-1", quantity: 3, restockType: "NO_RESTOCK" }],
      splitDispositionError: null,
    });

    const body = refundBody({
      picks,
      restockLocationId: "loc-west",
      shippingMinor: 0,
      reason: "",
      notify: false,
      transactions: [{ gateway: "stripe", amountMinor: 7500 }],
    });
    expect(body.refundLineItems).toEqual([{ lineItemId: "line-1", quantity: 3, restockType: "NO_RESTOCK" }]);
  });

  it("caps combined selectable quantity at refundableQuantity when a prior NO_RESTOCK refund lowered refundableQuantity", () => {
    // 3 ordered, 1 shipped, 1 previously refunded as NO_RESTOCK => refundableQuantity = 2, cancellable = 2, returnable = 1
    const cards = refundCards([
      makeLine({
        quantity: 3,
        fulfilledQuantity: 1,
        refundedQuantity: 1,
        refundableQuantity: 2,
        cancellableQuantity: 2,
        returnableQuantity: 1,
      }),
    ]);
    const unfulfilledLine = cards.find((c) => c.status === "unfulfilled")!.lines[0]!;
    const fulfilledLine = cards.find((c) => c.status === "fulfilled")!.lines[0]!;

    expect(unfulfilledLine.max).toBe(2);
    expect(fulfilledLine.max).toBe(1);
    expect(unfulfilledLine.refundableMax).toBe(2);
    expect(fulfilledLine.refundableMax).toBe(2);

    // Selecting 2 in Unfulfilled reduces Fulfilled selectable max to 0
    expect(maxSelectableForCardLine(fulfilledLine, "fulfilled", { [refundSelectionKey("unfulfilled", "line-1")]: 2 })).toBe(0);
    // Selecting 1 in Fulfilled reduces Unfulfilled selectable max to 1
    expect(maxSelectableForCardLine(unfulfilledLine, "unfulfilled", { [refundSelectionKey("fulfilled", "line-1")]: 1 })).toBe(1);
    // Programmatic picks exceeding refundableMax are rejected
    const overCap = buildRefundLineItems([
      { lineId: "line-1", productTitle: "Canvas Tote", refundableMax: 2, quantity: 2, status: "unfulfilled", restock: false },
      { lineId: "line-1", productTitle: "Canvas Tote", refundableMax: 2, quantity: 1, status: "fulfilled", restock: false },
    ]);
    expect(overCap.ok).toBe(false);
    expect(overCap.splitDispositionError).toContain("Only 2 unit(s)");
  });

  it("keeps non-restockable refundable units selectable on cancelled or bank-reversed orders and locks restock", () => {
    // Cancelled order with 2 unshipped units: cancellableQuantity = 0, refundableQuantity = 2
    const cancelledCards = refundCards([
      makeLine({
        quantity: 2,
        fulfilledQuantity: 0,
        refundedQuantity: 0,
        refundableQuantity: 2,
        cancellableQuantity: 0,
        returnableQuantity: 0,
      }),
    ]);
    expect(cancelledCards).toHaveLength(1);
    expect(cancelledCards[0]!.status).toBe("unfulfilled");
    expect(cancelledCards[0]!.lines[0]!.max).toBe(2);
    expect(cancelledCards[0]!.lines[0]!.restockableMax).toBe(0);
    expect(restockLock("unfulfilled", true, cancelledCards[0]!.lines)).toBe("Cancelled orders were already restocked.");

    // Bank-reversed RETURN on 1 fulfilled unit: returnableQuantity = 0, refundableQuantity = 1
    const reversedCards = refundCards([
      makeLine({
        quantity: 1,
        fulfilledQuantity: 1,
        refundedQuantity: 0,
        refundableQuantity: 1,
        cancellableQuantity: 0,
        returnableQuantity: 0,
      }),
    ]);
    expect(reversedCards).toHaveLength(1);
    expect(reversedCards[0]!.status).toBe("fulfilled");
    expect(reversedCards[0]!.lines[0]!.max).toBe(1);
    expect(reversedCards[0]!.lines[0]!.restockableMax).toBe(0);
    expect(restockLock("fulfilled", false, reversedCards[0]!.lines)).toContain("already restocked");
  });

  it("caps Fulfilled quantity at restockableMax while Restock is checked, allows non-restockable units when unchecked, and rejects invalid restock picks", () => {
    const cards = refundCards([
      makeLine({
        quantity: 4,
        fulfilledQuantity: 2,
        refundedQuantity: 0,
        refundableQuantity: 4,
        cancellableQuantity: 2,
        returnableQuantity: 1,
      }),
    ]);
    const unfulfilledLine = cards.find((c) => c.status === "unfulfilled")!.lines[0]!;
    const fulfilledLine = cards.find((c) => c.status === "fulfilled")!.lines[0]!;

    expect(unfulfilledLine.max).toBe(2);
    expect(unfulfilledLine.restockableMax).toBe(2);
    expect(fulfilledLine.max).toBe(2);
    expect(fulfilledLine.restockableMax).toBe(1);

    expect(maxSelectableForCardLine(fulfilledLine, "fulfilled", {}, true)).toBe(1);
    expect(maxSelectableForCardLine(fulfilledLine, "fulfilled", {}, false)).toBe(2);

    const invalidRestock = buildRefundLineItems([
      {
        lineId: "line-1",
        productTitle: "Canvas Tote",
        refundableMax: 4,
        restockableMax: 1,
        quantity: 2,
        status: "fulfilled",
        restock: true,
      },
    ]);
    expect(invalidRestock.ok).toBe(false);
    expect(invalidRestock.items).toEqual([]);
    expect(invalidRestock.splitDispositionError).toContain("Only 1 unit(s)");
    expect(invalidRestock.splitDispositionError).toContain("RETURN");
    expect(invalidRestock.splitDispositionError).toContain("NO_RESTOCK");
    expect(() =>
      refundBody({
        picks: [
          {
            lineId: "line-1",
            productTitle: "Canvas Tote",
            refundableMax: 4,
            restockableMax: 1,
            quantity: 2,
            status: "fulfilled",
            restock: true,
          },
        ],
        shippingMinor: 0,
        reason: "",
        notify: false,
        transactions: [{ gateway: "stripe", amountMinor: 5000 }],
      }),
    ).toThrow(/Only 1 unit\(s\)/);

    const validNoRestock = buildRefundLineItems([
      {
        lineId: "line-1",
        productTitle: "Canvas Tote",
        refundableMax: 4,
        restockableMax: 1,
        quantity: 2,
        status: "fulfilled",
        restock: false,
      },
    ]);
    expect(validNoRestock).toEqual({
      ok: true,
      items: [{ lineItemId: "line-1", quantity: 2, restockType: "NO_RESTOCK" }],
      splitDispositionError: null,
    });
  });
});
