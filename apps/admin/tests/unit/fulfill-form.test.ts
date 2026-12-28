import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/orders" }));

import { CancelForm, ArchiveForm, FulfillForm } from "../../src/app/(admin)/orders/[id]/order-panels.tsx";
import { fulfillBody } from "../../src/lib/fulfill-form.ts";

const html = (email: string | null) => renderToStaticMarkup(createElement(FulfillForm, { orderId: "o1", orderNumber: 1001, lines: [{ id: "l1", title: "Tee", variantTitle: "Large", remaining: 2 }], email, close: () => {} }));
const checkbox = (out: string) => /<input[^>]*type="checkbox"[^>]*>/.exec(out)?.[0] ?? "";

describe("the Fulfill items form: Send shipment details to your customer now", () => {
  it("offers the choice, on by default when the order has an email", () => {
    const out = html("ada@example.com");
    expect(out).toContain("Send shipment details to your customer now");
    expect(checkbox(out)).toContain("checked");
    expect(checkbox(out)).not.toContain("disabled");
    expect(out).toContain("ada@example.com");
  });

  it("is off, and cannot be turned on, when the order has no email", () => {
    const box = checkbox(html(null));
    expect(box).not.toContain("checked");
    expect(box).toContain("disabled");
    expect(html(null)).toContain("no email address");
  });

  it("sends notifyCustomer as an explicit true or false, and tracking only when given", () => {
    expect(fulfillBody({ tracking: "", company: "", notify: true, hasEmail: true })).toEqual({ notifyCustomer: true });
    expect(fulfillBody({ tracking: " 1Z9 ", company: " UPS ", notify: false, hasEmail: true })).toEqual({ trackingNumber: "1Z9", trackingCompany: "UPS", notifyCustomer: false });
    expect(fulfillBody({ tracking: "", company: "", notify: true, hasEmail: false })).toEqual({ notifyCustomer: false });
  });

  it("sends the lines only for a partial shipment, and a tracking URL only when given", () => {
    expect(fulfillBody({ tracking: "", company: "", notify: true, hasEmail: true, lines: null })).toEqual({ notifyCustomer: true });
    expect(fulfillBody({ tracking: "", company: "", url: " https://t.example/1 ", notify: false, hasEmail: true, lines: [{ orderLineId: "l1", quantity: 1 }] }))
      .toEqual({ lines: [{ orderLineId: "l1", quantity: 1 }], trackingUrl: "https://t.example/1", notifyCustomer: false });
  });
});

it.each([true, false])("keeps the separate subscription choice unchecked when linked=%s", hasSubscription => {
  const out = renderToStaticMarkup(createElement(CancelForm, { orderId: "o1", orderNumber: 1001, close: vi.fn(), staffName: "Staff", hasSubscription, cancelled: false }));
  expect(out.includes("Also cancel the subscription")).toBe(hasSubscription);
  expect(out.match(/checked=""/g)).toHaveLength(1);
  expect(out).toMatch(/Refund any payment separately.*cannot undo cancellation.*Restock items.*Keep order.*Cancel order/);
});

it("distinguishes archive from cancelling or refunding", () => {
  const out = renderToStaticMarkup(createElement(ArchiveForm, { orderId: "o1", orderNumber: 1001, close: vi.fn(), closed: false }));
  expect(out).toMatch(/Archived.*does not cancel the order or refund.*Cancel.*Archive order/);
});

it("offers no new cancellation for an already cancelled order without a held request", () => {
  const out = renderToStaticMarkup(createElement(CancelForm, {
    orderId: "o1", orderNumber: 1001, close: vi.fn(), staffName: "Staff", hasSubscription: true, cancelled: true,
  }));
  expect(out).toContain("Refund any payment separately");
  expect(out).not.toContain("cm.order.cancel");
  expect(out).not.toContain("Also cancel the subscription");
});
