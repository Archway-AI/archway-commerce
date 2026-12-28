import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { DraftOrderForm } from "../../src/app/(admin)/drafts/new/draft-order-form.tsx";
import { PrintPicker } from "../../src/app/(admin)/orders/packing-slips/print-picker.tsx";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

it("submits the draft from the title and keeps shipping and billing inputs", () => {
  const markup = renderToStaticMarkup(createElement(DraftOrderForm, { currency: "USD", options: [], customers: [] }));
  expect(markup).toMatch(/id="new-draft".*form="new-draft".*Create draft order.*Shipping address.*Billing address.*Customer email/s);
  expect(markup).toContain('role="checkbox"');
  expect(markup).toContain("Creating a draft does not collect payment");
  expect(markup.match(/type="submit"/g)).toHaveLength(1);
});

it("prints only the selected orders present on the page", () => {
  const markup = renderToStaticMarkup(createElement(PrintPicker, {
    orders: [4, 8, 9].map(number => ({ number, customerName: "Test buyer", itemCount: 5, email: "buyer@example.org", created: "2024-05-12", lineCount: 2, paymentStatus: "paid" })),
    total: 58, hasNextPage: true,
    initialSelected: [9, 4, 42],
  }));
  expect(markup).toContain("/api/packing-slips?orders=4,9");
  expect(markup).toContain("3 of 58 orders to pack");
  expect(markup).toContain("2 selected");
  expect(markup).toContain("Test buyer");
  expect(markup).toContain(">5<");
});

it("offers the payment link before manual payment and explains who sends it", async () => {
  const { DraftPayment } = await import("../../src/app/(admin)/drafts/[id]/draft-payment.tsx");
  const markup = renderToStaticMarkup(createElement(DraftPayment, {
    draftId: "draft", version: 1, email: null, completed: false, orderId: null,
    order: null, paymentUrl: null, totalLabel: "$12.00",
  }));
  expect(markup).toMatch(/Customer email.*Copy the payment link.*disabled[^>]*>Create payment link.*disabled[^>]*>Mark as paid/s);
});

it("links a converted draft to the unpaid order without offering conversion again", async () => {
  const { DraftPayment } = await import("../../src/app/(admin)/drafts/[id]/draft-payment.tsx");
  const markup = renderToStaticMarkup(createElement(DraftPayment, {
    draftId: "draft", version: 2, email: "buyer@example.org", completed: true, orderId: "order",
    order: { id: "order", number: 1001, financialStatus: "pending", manualPayment: false }, paymentUrl: null, totalLabel: "$12.00",
  }));
  expect(markup).toContain('href="/orders/order"');
  expect(markup).toContain("Open order #1001");
  expect(markup).not.toMatch(/Create payment link|Mark as paid/);
});

it("requires restoring an archived checkout before creating a checkout link", async () => {
  const { AbandonedOpsCard } = await import("../../src/app/(admin)/abandoned-checkouts/[id]/staff-note-card.tsx");
  const render = (initialArchived: boolean) => renderToStaticMarkup(createElement(AbandonedOpsCard, {
    checkoutId: "cart", initialArchived, initialNote: null, orderNumber: null, principalKind: "person", principalRole: "owner",
  }));
  expect(render(true)).toMatch(/Unarchive.*<button[^>]*disabled[^>]*>Create checkout link/s);
  expect(render(true)).not.toContain('href="/checkout-links/new"');
  expect(render(false)).toContain('href="/checkout-links/new"');
});
