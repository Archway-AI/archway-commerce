import { describe, expect, it } from "vitest";
import { executeCoordinatedRefund } from "./refund-exec.ts";
import {
  allocateTransactionsForLegs,
  buildCoordinatedRefundRequests,
  buildMixedLinePicks,
  buildRefundExecutionPlan,
  buildRefundLineItems,
  buildSuggestBody,
  canConfirmRefund,
  combineSuggestedRefunds,
  deriveLegIdempotencyKey,
  maxSelectableForCardLine,
  refundBody,
  refundCards,
  refundSelectionKey,
  restockLock,
  type RefundFormLine,
  type RefundQuoteState,
  type SuggestedRefundQuote,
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

describe("atomic mixed Return + Cancel coordinated execution plan", () => {
  it("stays single-leg when only one disposition is chosen, and builds a 2-leg ordered RETURN + CANCEL plan when both are chosen", () => {
    const line = makeLine({
      quantity: 3,
      fulfilledQuantity: 1,
      refundableQuantity: 3,
      cancellableQuantity: 2,
      returnableQuantity: 1,
    });

    const singleCancel = buildRefundExecutionPlan(
      buildMixedLinePicks(line, { returnQuantity: 0, cancelQuantity: 2 }),
      "loc-west",
      500,
    );
    expect(singleCancel.ok).toBe(true);
    expect(singleCancel.mode).toBe("single");
    expect(singleCancel.legs).toHaveLength(1);
    expect(singleCancel.legs[0]).toMatchObject({
      id: "single",
      keySuffix: "",
      items: [{ lineItemId: "line-1", quantity: 2, restockType: "CANCEL" }],
      shippingMinor: 500,
    });

    const coordinated = buildRefundExecutionPlan(
      buildMixedLinePicks(line, { returnQuantity: 1, cancelQuantity: 2 }),
      "loc-west",
      500,
    );
    expect(coordinated.ok).toBe(true);
    expect(coordinated.mode).toBe("coordinated");
    expect(coordinated.legs).toHaveLength(2);
    expect(coordinated.legs[0]).toMatchObject({
      id: "return",
      keySuffix: ":return",
      items: [{ lineItemId: "line-1", quantity: 1, restockType: "RETURN", locationId: "loc-west" }],
      shippingMinor: 500,
    });
    expect(coordinated.legs[1]).toMatchObject({
      id: "cancel",
      keySuffix: ":cancel",
      items: [{ lineItemId: "line-1", quantity: 2, restockType: "CANCEL" }],
      shippingMinor: null,
    });
    expect(deriveLegIdempotencyKey("ui-refund-ord-1-abc", "return")).toBe("ui-refund-ord-1-abc:return");
    expect(deriveLegIdempotencyKey("ui-refund-ord-1-abc", "cancel")).toBe("ui-refund-ord-1-abc:cancel");
    expect(deriveLegIdempotencyKey("ui-refund-ord-1-abc", "single")).toBe("ui-refund-ord-1-abc");
  });

  it("rejects mixed picks that exceed refundableQuantity or restockableMax", () => {
    const line = makeLine({
      quantity: 3,
      fulfilledQuantity: 1,
      refundedQuantity: 1,
      refundableQuantity: 2,
      cancellableQuantity: 2,
      returnableQuantity: 1,
    });

    const overRefundable = buildRefundExecutionPlan(
      buildMixedLinePicks(line, { returnQuantity: 1, cancelQuantity: 2 }),
    );
    expect(overRefundable.ok).toBe(false);
    expect(overRefundable.error).toContain("Only 2 unit(s)");

    const overReturnable = buildRefundExecutionPlan([
      { lineId: "line-1", productTitle: "Canvas Tote", refundableMax: 3, restockableMax: 1, quantity: 2, status: "fulfilled", restock: true },
      { lineId: "line-1", productTitle: "Canvas Tote", refundableMax: 3, restockableMax: 2, quantity: 1, status: "unfulfilled", restock: true },
    ]);
    expect(overReturnable.ok).toBe(false);
    expect(overReturnable.error).toContain("RETURN-restocked");
  });

  it("combines per-leg suggested quotes with exact BigInt sums and respects multi-tender gateway caps", () => {
    const leg1: SuggestedRefundQuote = {
      amountMinor: "2700",
      subtotalMinor: "2500",
      totalTaxMinor: "200",
      maximumRefundableMinor: "8100",
      shipping: { amountMinor: "0", maximumRefundableMinor: "500" },
      suggestedTransactions: [
        { gateway: "gift_card", amountMinor: "2700", maximumRefundableMinor: "3000" },
        { gateway: "stripe", amountMinor: "0", maximumRefundableMinor: "5100" },
      ],
    };
    const leg2: SuggestedRefundQuote = {
      amountMinor: "5400",
      subtotalMinor: "5000",
      totalTaxMinor: "400",
      maximumRefundableMinor: "8100",
      shipping: { amountMinor: "0", maximumRefundableMinor: "500" },
      suggestedTransactions: [
        { gateway: "gift_card", amountMinor: "3000", maximumRefundableMinor: "3000" },
        { gateway: "stripe", amountMinor: "2400", maximumRefundableMinor: "5100" },
      ],
    };

    const combined = combineSuggestedRefunds([leg1, leg2]);
    expect(combined).toEqual({
      amountMinor: "8100",
      subtotalMinor: "7500",
      totalTaxMinor: "600",
      maximumRefundableMinor: "8100",
      shipping: { amountMinor: "0", maximumRefundableMinor: "500" },
      suggestedTransactions: [
        { gateway: "gift_card", amountMinor: "3000", maximumRefundableMinor: "3000" },
        { gateway: "stripe", amountMinor: "5100", maximumRefundableMinor: "5100" },
      ],
    });

    const allocated = allocateTransactionsForLegs(
      [
        { gateway: "gift_card", amountMinor: 3000 },
        { gateway: "stripe", amountMinor: 5100 },
      ],
      [2700, 5400],
    );
    expect(allocated).toEqual([
      [{ gateway: "gift_card", amountMinor: 2700 }],
      [
        { gateway: "gift_card", amountMinor: 300 },
        { gateway: "stripe", amountMinor: 5100 },
      ],
    ]);
  });

  it("executes both legs with deterministic derived keys, surfaces exact per-leg receipts on Leg 2 failure, and retries only Leg 2", async () => {
    const plan = buildRefundExecutionPlan(
      buildMixedLinePicks(makeLine(), { returnQuantity: 1, cancelQuantity: 2 }),
      "loc-east",
      0,
    );
    expect(plan.ok && plan.mode === "coordinated").toBe(true);
    if (!plan.ok || plan.mode !== "coordinated") return;

    const legQuotes: SuggestedRefundQuote[] = [
      {
        amountMinor: "2500", subtotalMinor: "2500", totalTaxMinor: "0", maximumRefundableMinor: "7500",
        shipping: { amountMinor: "0", maximumRefundableMinor: "0" },
        suggestedTransactions: [{ gateway: "stripe", amountMinor: "2500", maximumRefundableMinor: "7500" }],
      },
      {
        amountMinor: "5000", subtotalMinor: "5000", totalTaxMinor: "0", maximumRefundableMinor: "7500",
        shipping: { amountMinor: "0", maximumRefundableMinor: "0" },
        suggestedTransactions: [{ gateway: "stripe", amountMinor: "5000", maximumRefundableMinor: "7500" }],
      },
    ];
    const requests = buildCoordinatedRefundRequests({
      baseKey: "ui-refund-ord-1-fixed",
      plan,
      legQuotes,
      transactions: [{ gateway: "stripe", amountMinor: 7500 }],
      reason: "customer changed mind",
      notify: true,
    });
    expect(requests.map((r) => [r.legId, r.idempotencyKey, r.amountMinor, r.body.notify])).toEqual([
      ["return", "ui-refund-ord-1-fixed:return", 2500, false],
      ["cancel", "ui-refund-ord-1-fixed:cancel", 5000, true],
    ]);

    const sent: { key: string; body: unknown }[] = [];
    const partial = await executeCoordinatedRefund({
      baseKey: "ui-refund-ord-1-fixed",
      legs: requests,
      call: async (body, key) => {
        sent.push({ key, body });
        if (key.endsWith(":return")) {
          return { ok: true, status: 201, data: { refund: { id: "ref-ret-1", status: "succeeded" } }, pending: null, error: null, requestId: "req-1" };
        }
        return { ok: false, status: 409, data: { error: "Cancel inventory conflict" }, pending: null, error: "Cancel inventory conflict", requestId: "req-2" };
      },
    });
    expect(sent.map((s) => s.key)).toEqual(["ui-refund-ord-1-fixed:return", "ui-refund-ord-1-fixed:cancel"]);
    expect(partial.status).toBe("partial_failure");
    expect(partial.receipts).toMatchObject([
      { legId: "return", idempotencyKey: "ui-refund-ord-1-fixed:return", status: "succeeded", refundId: "ref-ret-1", amountMinor: 2500, error: null },
      { legId: "cancel", idempotencyKey: "ui-refund-ord-1-fixed:cancel", status: "failed", refundId: null, amountMinor: 5000, error: "Cancel inventory conflict." },
    ]);

    sent.length = 0;
    const retried = await executeCoordinatedRefund({
      baseKey: "ui-refund-ord-1-fixed",
      legs: requests,
      priorReceipts: partial.receipts,
      call: async (body, key) => {
        sent.push({ key, body });
        return { ok: true, status: 201, data: { refund: { id: "ref-can-2", status: "succeeded" } }, pending: null, error: null, requestId: "req-3" };
      },
    });
    expect(sent.map((s) => s.key)).toEqual(["ui-refund-ord-1-fixed:cancel"]);
    expect(retried.status).toBe("completed");
    expect(retried.receipts.map((r) => [r.legId, r.status, r.refundId])).toEqual([
      ["return", "succeeded", "ref-ret-1"],
      ["cancel", "succeeded", "ref-can-2"],
    ]);
  });

  it("stops before Leg 2 if Leg 1 fails or has an unknown outcome", async () => {
    const plan = buildRefundExecutionPlan(buildMixedLinePicks(makeLine(), { returnQuantity: 1, cancelQuantity: 2 }));
    if (!plan.ok || plan.mode !== "coordinated") throw new Error("expected coordinated plan");
    const requests = buildCoordinatedRefundRequests({
      baseKey: "refund-1",
      plan,
      legQuotes: [
        { amountMinor: "2500", subtotalMinor: "2500", totalTaxMinor: "0", maximumRefundableMinor: "7500", shipping: { amountMinor: "0", maximumRefundableMinor: "0" }, suggestedTransactions: [] },
        { amountMinor: "5000", subtotalMinor: "5000", totalTaxMinor: "0", maximumRefundableMinor: "7500", shipping: { amountMinor: "0", maximumRefundableMinor: "0" }, suggestedTransactions: [] },
      ],
      transactions: [{ gateway: "stripe", amountMinor: 7500 }],
      reason: "",
      notify: false,
    });
    const keys: string[] = [];
    const stopped = await executeCoordinatedRefund({
      baseKey: "refund-1",
      legs: requests,
      call: async (_body, key) => {
        keys.push(key);
        throw new Error("socket closed");
      },
    });
    expect(keys).toEqual(["refund-1:return"]);
    expect(stopped.status).toBe("stopped_at_first_leg");
    expect(stopped.receipts[0]?.status).toBe("unknown");
    expect(stopped.receipts[1]?.status).toBe("pending");
  });
});
