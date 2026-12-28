import { describe, expect, it } from "vitest";
import type { ReturnView } from "../../src/lib/engine-types.ts";
import { matchesReturn, canCancelReturn, estimateReturn, exchangeSummary, formatNetBalance, humanReason, percentOfMinor, returnStatusMeta, returnStatusWord, returnTimelineEvents } from "../../src/lib/returns.ts";
import type { LabelView } from "../../src/lib/shipping-labels.ts";

const policy = { restockingFeePercent: 10, freeReturnShipping: false, effectiveReturnShippingFeeMinor: "500" };

function ret(over: Partial<ReturnView> = {}): ReturnView {
  return {
    id: "r1",
    name: "R1001",
    status: "REQUESTED",
    isExchange: false,
    exchangeLineItems: [],
    settlements: [],
    totalQuantity: 2,
    decline: null,
    requestedAt: "2026-12-01T10:00:00Z",
    requestApprovedAt: null,
    declinedAt: null,
    closedAt: null,
    financialSummary: { currency: "USD", netDifferenceMinor: "0" },
    ...over,
  } as unknown as ReturnView;
}

describe("percentOfMinor", () => {
  it("rounds half up and keeps two decimals of the percent", () => {
    expect(percentOfMinor(1000n, 10)).toBe(100n);
    expect(percentOfMinor(1005n, 10)).toBe(101n); // 100.5 rounds up
    expect(percentOfMinor(1000n, 12.5)).toBe(125n);
  });
  it("is zero for no amount or no percent", () => {
    expect(percentOfMinor(0n, 10)).toBe(0n);
    expect(percentOfMinor(1000n, 0)).toBe(0n);
    expect(percentOfMinor(1000n, Number.NaN)).toBe(0n);
  });
});

describe("estimateReturn", () => {
  it("takes the restocking and shipping fees off the credit", () => {
    const e = estimateReturn({ returns: [{ unitPriceMinor: "2000", quantity: 2 }], exchanges: [], policy });
    expect(e.returnTotalMinor).toBe(4000n);
    expect(e.restockingFeeMinor).toBe(400n);
    expect(e.shippingFeeMinor).toBe(500n);
    expect(e.creditMinor).toBe(3100n);
    expect(e.netMinor).toBe(-3100n); // a refund
  });

  it("charges nothing when the policy is free or missing", () => {
    const free = estimateReturn({ returns: [{ unitPriceMinor: "1000", quantity: 1 }], exchanges: [], policy: { restockingFeePercent: 0, freeReturnShipping: true, effectiveReturnShippingFeeMinor: "500" } });
    expect(free.restockingFeeMinor + free.shippingFeeMinor).toBe(0n);
    expect(free.creditMinor).toBe(1000n);
    expect(estimateReturn({ returns: [{ unitPriceMinor: "1000", quantity: 1 }], exchanges: [], policy: null }).creditMinor).toBe(1000n);
  });

  it("has no shipping fee when nothing is selected", () => {
    const e = estimateReturn({ returns: [], exchanges: [], policy });
    expect(e.shippingFeeMinor).toBe(0n);
    expect(e.netMinor).toBe(0n);
  });

  it("never lets the credit go below zero", () => {
    const e = estimateReturn({ returns: [{ unitPriceMinor: "300", quantity: 1 }], exchanges: [], policy });
    expect(e.creditMinor).toBe(0n);
  });

  it("applies the exchange discount and shows the balance to collect", () => {
    const e = estimateReturn({
      returns: [{ unitPriceMinor: "2000", quantity: 1 }],
      exchanges: [{ unitPriceMinor: "3000", quantity: 2, discountPercent: 50 }],
      policy: { restockingFeePercent: 0, freeReturnShipping: true, effectiveReturnShippingFeeMinor: "0" },
    });
    expect(e.exchangeTotalMinor).toBe(3000n);
    expect(e.netMinor).toBe(1000n); // collect
  });
});

describe("formatNetBalance", () => {
  const summary = (net: string) => ({ status: "OPEN", financialSummary: { netDifferenceMinor: net, currency: "USD" } }) as Pick<ReturnView, "financialSummary" | "status">;
  it("says Collect, Refund or Even", () => {
    expect(formatNetBalance(summary("1250"))).toBe("Collect $12.50");
    expect(formatNetBalance(summary("-1250"))).toBe("Refund $12.50");
    expect(formatNetBalance(summary("0"))).toBe("Even");
    expect(formatNetBalance({ ...summary("-1250"), status: "CANCELED" })).toBe("No balance");
  });
});

describe("canceling a return", () => {
  const item = { processedQuantity: 0, restockedQuantity: 0 } as ReturnView["returnLineItems"][number];
  const open = ret({ status: "OPEN", returnLineItems: [item] });

  it("checks all items, exchanges, settlements and refund claims", () => {
    expect(canCancelReturn(open, [])).toBe(true);
    expect(canCancelReturn({ ...open, status: "CLOSED" }, [])).toBe(false);
    expect(canCancelReturn({ ...open, isExchange: true }, [])).toBe(false);
    expect(canCancelReturn({ ...open, returnLineItems: [item, { ...item, processedQuantity: 1 }] }, [])).toBe(false);
    expect(canCancelReturn({ ...open, returnLineItems: [{ ...item, restockedQuantity: 1 }] }, [])).toBe(false);
    expect(canCancelReturn({ ...open, refund: { requestedMinor: "10" } as NonNullable<ReturnView["refund"]> }, [])).toBe(false);
    expect(canCancelReturn({ ...open, settlements: [{ status: "pending" }] as ReturnView["settlements"] }, [])).toBe(false);
  });

  it("blocks pending and purchased labels while allowing failed and voided ones", () => {
    for (const status of ["pending", "purchased", "purchased_unreadable", "failed", "voided"]) {
      expect(canCancelReturn(open, [{ status } as LabelView])).toBe(status === "failed" || status === "voided");
    }
  });
});

describe("labels", () => {
  it("names return statuses and reasons in plain words", () => {
    expect(returnStatusMeta("OPEN")).toEqual({ label: "Return in progress", tone: "info" });
    expect(returnStatusMeta("DECLINED").tone).toBe("critical");
    expect(returnStatusMeta("CANCELED")).toEqual({ label: "Return canceled", tone: "neutral" });
    expect(returnStatusWord("CANCELED")).toBe("Canceled");
    expect(returnStatusWord("REQUESTED")).toBe("Requested");
    expect(humanReason("DEFECTIVE")).toBe("Damaged or defective");
    expect(humanReason("FINAL_SALE")).toBe("Final sale item");
    expect(humanReason("SOMETHING_NEW")).toBe("something new");
  });
});

describe("returnTimelineEvents", () => {
  it("preserves the approval and timestamps cancellation from the terminal update", () => {
    const canceled = ret({ status: "CANCELED", requestApprovedAt: "2026-12-02T10:00:00Z", updatedAt: "2026-12-03T10:00:00Z" });
    const events = returnTimelineEvents([canceled]);
    expect(events.map((event) => event.label)).toEqual(["Return R1001 requested", "Return R1001 approved", "Return R1001 canceled"]);
    expect(events.at(-1)?.at).toBe(canceled.updatedAt);
  });

  it("lists a requested return once", () => {
    const events = returnTimelineEvents([ret()]);
    expect(events).toEqual([{ at: "2026-12-01T10:00:00Z", label: "Return R1001 requested", detail: "2 items" }]);
  });

  it("adds approval, settlements and closing for an exchange", () => {
    const exchange = ret({
      isExchange: true,
      totalQuantity: 1,
      exchangeLineItems: [{ quantity: 2, title: "Cap" }] as unknown as ReturnView["exchangeLineItems"],
      requestApprovedAt: "2026-12-02T10:00:00Z",
      settlements: [{ direction: "charge", status: "succeeded", amountMinor: "500", currency: "USD", updatedAt: "2026-12-03T10:00:00Z" }] as unknown as ReturnView["settlements"],
      closedAt: "2026-12-04T10:00:00Z",
    });
    expect(exchangeSummary(exchange)).toBe("2 × Cap");
    const labels = returnTimelineEvents([exchange]).map((e) => e.label);
    expect(labels).toEqual(["Exchange R1001 requested", "Exchange R1001 approved", "Exchange payment succeeded", "Exchange R1001 closed"]);
    expect(returnTimelineEvents([exchange])[0]!.detail).toBe("1 item, exchange for 2 × Cap");
  });

  it("explains a decline", () => {
    const declined = ret({ status: "DECLINED", declinedAt: "2026-12-02T10:00:00Z", decline: { reason: "FINAL_SALE", note: "Marked final sale" } });
    const event = returnTimelineEvents([declined]).find((e) => e.label.endsWith("declined"));
    expect(event?.detail).toBe("Final sale item: Marked final sale");
  });
});

it("finds a return by name, order number or status without matching unrelated records", () => {
  const item = ret({ order: { id: "order", legacyResourceId: "4", number: 485, name: "#485" } });
  expect(matchesReturn(item, " r1001 ")).toBe(true);
  expect(matchesReturn(item, "485")).toBe(true);
  expect(matchesReturn(item, "requested")).toBe(true);
  expect(matchesReturn(item, "open")).toBe(false);
});
