import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CancelForm } from "../../src/app/(admin)/orders/[id]/order-panels.tsx";

const held = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/held-request.ts", () => ({ lockedBody: held }));
vi.mock("../../src/components/use-governed-action.ts", () => ({
  useGovernedAction: () => ({ unsettled: true, feedback: null }),
}));

const render = () => renderToStaticMarkup(createElement(CancelForm, {
  orderId: "order", orderNumber: 12, close: vi.fn(), staffName: "Staff", hasSubscription: true, cancelled: true,
}));

it("shows the previous cancellation choices without editable fields", () => {
  held.mockReturnValue({ reason: "fraud", restock: false, cancelSubscription: true });
  const html = render();
  expect(html).toMatch(/Fraudulent order.*Restock items.*No.*cancel the subscription.*Yes.*Confirm previous cancellation/s);
  expect(html).not.toMatch(/combobox|checkbox/);
});

it("explains which choices to repeat after a sign out", () => {
  held.mockReturnValue(null);
  expect(render()).toContain("Choose the same reason, restock option and subscription option as before.");
});
