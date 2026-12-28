import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ReturnView } from "../../src/lib/engine-types.ts";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/orders/1/return",
  useSearchParams: () => new URLSearchParams(),
}));

const { ReturnOrder } = await import("../../src/app/(admin)/orders/[id]/return/return-order.tsx");
const { ReturnActions } = await import("../../src/app/(admin)/returns/[id]/return-actions.tsx");

describe("the order's Return flow", () => {
  it("lists the order's items with a checkbox each, the exchange card, the summary and both ways to submit", () => {
    const out = renderToStaticMarkup(
      createElement(ReturnOrder, {
        orderId: "o1",
        orderNumber: 1001,
        currency: "USD",
        lines: [{ id: "l1", title: "Heavyweight Cotton Tee", variantTitle: "M", sku: "TEE-M", unitPriceMinor: "2500", quantity: 2 }],
        variants: [],
        policy: { returnWindowDays: 30, finalSaleTags: [], restockingFeePercent: 10, freeReturnShipping: false, returnShippingFeeMinor: "500", effectiveReturnShippingFeeMinor: "500", allowExchanges: true, updatedAt: null, version: 1 },
      }),
    );
    expect(out).toContain("Heavyweight Cotton Tee");
    expect(out).toContain('aria-label="Return Heavyweight Cotton Tee"');
    expect(out).not.toContain("Add exchange item");
    expect(out).toContain("Exchanges are unavailable for this order.");
    expect(out).toContain("Exchanges are unavailable");
    expect(out).not.toContain("Replacement item");
    expect(out).toContain("Internal note");
    expect(out).toContain("Request return");
    expect(out).toContain("Create return");
    expect(out).toContain("Net difference");
    expect(out).toContain("Return shipping");
  });
});

describe("a return's header actions", () => {
  const base = { id: "r1", status: "REQUESTED", isExchange: false, version: 1, returnLineItems: [], financialSummary: { currency: "USD" } } as unknown as ReturnView;
  const html = (r: ReturnView, canCancel = false) => renderToStaticMarkup(createElement(ReturnActions, { returnData: r, canCancel, balanceDueMinor: "0", refundableMinor: "0" }));

  it("offers approve and decline on a requested return", () => {
    const out = html(base);
    expect(out).toContain("Approve return");
    expect(out).toContain("Decline");
  });

  it("offers receive, restock, close and refund on an open one", () => {
    const open = {
      ...base,
      status: "OPEN",
      returnLineItems: [{ id: "i1", unprocessedQuantity: 1, processedQuantity: 0, restockedQuantity: 0 }],
    } as unknown as ReturnView;
    const out = renderToStaticMarkup(createElement(ReturnActions, { returnData: open, canCancel: false, balanceDueMinor: "0", refundableMinor: "1000" }));
    expect(out).toContain("Mark received");
    expect(out).toContain("Close return");
    expect(out).toContain("Refund $10.00");
    expect(out).not.toContain("Approve return");
    expect(out).not.toContain("Cancel return");
  });

  it("offers cancellation on eligible open returns and reopening on closed returns only", () => {
    const open = html({ ...base, status: "OPEN" }, true);
    expect(open).toContain('data-archway-action="cm.return.cancel"');
    expect(open).not.toContain("Reopen return");
    const closed = html({ ...base, status: "CLOSED" });
    expect(closed).toContain('data-archway-action="cm.return.reopen"');
    expect(closed).not.toContain("Cancel return");
    for (const status of ["DECLINED", "CANCELED"] as const) {
      expect(html({ ...base, status })).not.toContain("data-archway-action");
    }
  });
});

describe("a refused action shows the engine's reason, not a bare reload notice", () => {
  it("a 409 with a message (a tax refusal, a balance already covered) is shown as it is, with Reload beside it", async () => {
    const { Result } = await import("../../src/app/(admin)/orders/[id]/order-panels.tsx");
    const shown = renderToStaticMarkup(createElement(Result, { feedback: { kind: "conflict", message: "order #1001 was charged tax. An exchange needs the tax worked out" } }));
    expect(shown).toContain("was charged tax");
    expect(shown).toContain("Reload");
    const plain = renderToStaticMarkup(createElement(Result, { feedback: { kind: "conflict", message: null } }));
    expect(plain).toContain("This record changed since you opened it");
  });
});
