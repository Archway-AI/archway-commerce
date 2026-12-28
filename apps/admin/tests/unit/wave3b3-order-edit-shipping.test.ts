import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { EditOrder } from "../../src/app/(admin)/orders/[id]/edit/edit-order.tsx";

vi.mock("next/navigation", () => ({ usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

describe("Wave UX-3b-3 Order Edit shipping fees UI", () => {
  it("renders the Shipping fees card and Add shipping fee action on the EditOrder screen", () => {
    const out = html(
      createElement(EditOrder, {
        orderId: "00000000-0000-4000-8000-000000000022",
        orderNumber: 1042,
        currency: "USD",
        email: "buyer@example.com",
        cancelled: false,
      }),
    );
    expect(out).toContain(">Each</th>");
    expect(out).toContain("Shipping fees");
    expect(out).toContain("Add shipping fee");
  });
});

it("lets the notification question say Back while other confirmations keep Cancel", async () => {
  const { ConfirmDialog } = await import("../../src/components/ui/dialog.tsx");
  const { Children, isValidElement } = await import("react");
  function labels(node: import("react").ReactNode): string[] {
    if (typeof node === "string") return [node];
    return isValidElement<{ children?: import("react").ReactNode }>(node) ? Children.toArray(node.props.children).flatMap(labels) : [];
  }
  const props = { open: true, onOpenChange: vi.fn(), onConfirm: vi.fn(), confirmLabel: "Update order", title: "Send order update?", description: "Email the customer" };
  expect(labels(ConfirmDialog({ ...props, cancelLabel: "Back" }))).toContain("Back");
  expect(labels(ConfirmDialog(props))).toContain("Cancel");
});
