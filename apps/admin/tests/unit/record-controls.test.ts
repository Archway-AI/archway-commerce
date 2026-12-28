import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";
import { Button } from "../../src/components/ui/button.tsx";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ApprovalReview } from "../../src/app/(admin)/approvals/[id]/approval-review.tsx";
import { RangeMenu } from "../../src/components/range-menu.tsx";
import { SaveBar } from "../../src/components/save-bar.tsx";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => "/approvals" }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: async () => ({ principal: { id: "reviewer", role: "owner", kind: "person" } }) }));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: async () => "UTC" }));
vi.mock("../../src/lib/engine.ts", () => ({
  engineOrgFetch: async (_session: unknown, path: string) => ({
    ok: true, data: path.startsWith("/payments-check") ? { findings: [{ id: "difference", kind: "refund_not_in_commerce", stripeAmount: "10.00", commerceAmount: null, currency: "USD", orderNumber: 101, message: "Stripe refunded $10.00 (pending). Commerce has no record of this refund.", firstSeenAt: "2026-01-01T00:00:00Z" }], openCount: 1, lastCheck: { latestStatus: null, latestStartedAt: null, finishedAt: null }, pageInfo: { nextCursor: null } } : path === "/orders/o1" ? { order: { id: "o1", number: 105 } } : {
      approval: {
        id: "refund", action: "cm.payment.refund", movesMoney: true, status: "pending",
        requester: { id: "staff", display: "Staff", kind: "person" }, params: { orderId: "o1" },
      },
    },
  }),
}));

// Render the contents of the two portals inline so the server test can inspect
// the actual review, footer and leave actions without a browser document.
vi.mock("@archwayai/ui/ui", async importOriginal => {
  const shared = await importOriginal<typeof import("@archwayai/ui/ui")>();
  return {
    ...shared,
    SidePanel: ({ children, footer, recordKey }: { children: ReactNode; footer: ReactNode; recordKey: string }) =>
      createElement("aside", { id: recordKey }, children, createElement("footer", null, footer)),
    DialogContent: ({ children }: { children: ReactNode }) => createElement("section", null, children),
  };
});

it("opens the requested refund with the order link and note before the decision buttons", async () => {
  const markup = html(await ApprovalReview({ id: "refund", closeHref: "/approvals?status=pending" }));
  expect(markup).toContain('<aside id="refund">');
  expect(markup).toContain('href="/orders/105"');
  expect(markup).toContain('href="/approvals/refund"');
  expect(markup).toContain('maxLength="500"');
  expect(markup).toContain("Moves money");
  expect(markup).toMatch(/Say why you decline.*Up to 500 characters.*Approval runs the refund.*bg-danger.*Approve and run refund.*border-line.*Decline.*<footer><div><\/div><\/footer>/s);
});

it("offers staying or leaving and a primary save for a dirty product", () => {
  const markup = html(createElement(SaveBar, { dirty: true, onSave: vi.fn(), onDiscard: vi.fn(), action: "cm.product.update" }));
  expect(markup).toContain("Leave without saving?");
  expect(markup).toContain("Stay");
  expect(markup).toMatch(/data-variant="primary"[^>]*>Leave</);
  expect(markup).toMatch(/data-variant="primary"[^>]*>Save</);
});

it("renders the current date range as a single selector", () => {
  const markup = html(createElement(RangeMenu, {
    basePath: "/", range: "30d", params: {}, ranges: [{ key: "7d", label: "Last 7 days" }, { key: "30d", label: "Last 30 days" }],
  }));
  expect(markup.match(/role="combobox"/g)).toHaveLength(1);
  expect(markup).toContain('aria-label="Date range"');
  expect(markup).toContain("Last 30 days");
});

it("keeps implicit buttons and linked actions primary and outlines opt-in", () => {
  expect(html(createElement(Button, null, "Save"))).toContain('data-variant="primary"');
  expect(html(createElement(Button, { asChild: true }, createElement("a", { href: "/" }, "Open")))).toContain("bg-primary");
  expect(html(createElement(Button, { variant: "outline" }, "Print"))).toContain('data-variant="secondary"');
});

it("explains when payments are compared, how differences clear and who can dismiss them", async () => {
  const { default: PaymentsCheckPage } = await import("../../src/app/(admin)/payments-check/page.tsx");
  const markup = html(createElement(TooltipProvider, null, await PaymentsCheckPage({ searchParams: Promise.resolve({}) })));
  expect(markup).toContain("$10.00 refunded");
  expect(markup).toContain("Stripe has a refund that Commerce does not show");
  expect(markup).toContain(">Stripe refunded $10.00 (pending). Commerce has no record of this refund.</");
  expect(markup).toContain("Next scheduled check at 17 minutes past the hour (UTC)");
  expect(markup).toContain("every hour for the last two days");
  expect(markup).toContain("Each difference stays here until a later check finds both sides equal or an owner dismisses it with a reason.");
  expect(markup).toContain("Only owners can dismiss a difference. Dismissal is final.");
});

it("shows the linked order instead of offering payment recovery again", async () => {
  const { AbandonedRecoveryActions } = await import("../../src/app/(admin)/abandoned-checkouts/[id]/recovery-actions.tsx");
  const markup = html(createElement(AbandonedRecoveryActions, {
    checkoutId: "one", recoveredOrderNumber: 102, hasStripeSession: true, canRecoverPayment: true,
    principalKind: "person", principalRole: "owner",
  }));
  expect(markup).toContain("Linked order");
  expect(markup).toContain('href="/orders/102"');
  expect(markup).not.toContain("recover-checkout-btn");
});
