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
    expect(out).toContain("Shipping fees");
    expect(out).toContain("Add shipping fee");
  });
});
