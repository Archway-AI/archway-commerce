import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import ApprovalDetailPage from "../../src/app/(admin)/approvals/[id]/page.tsx";

vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: async () => ({ principal: { role: "owner" } }) }));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: async () => "UTC" }));
vi.mock("../../src/app/(admin)/approvals/approval-decision.tsx", () => ({ ApprovalDecision: () => null }));
vi.mock("../../src/lib/engine.ts", () => ({
  engineOrgFetch: async () => ({
    ok: true,
    data: {
      approval: {
        id: "refund-approval",
        action: "cm.payment.refund",
        status: "outcome_unknown",
        movesMoney: true,
        requester: { display: "Shop owner", kind: "person" },
        createdAt: "2026-12-07T13:00:00Z",
        expiresAt: "2026-12-14T13:00:00Z",
        outcome: { unknown: true, reason: "Stripe timed out" },
      },
    },
  }),
}));

it("warns staff to wait before refunding again when the outcome is unknown", async () => {
  const page = await ApprovalDetailPage({ params: Promise.resolve({ id: "refund-approval" }) });
  const markup = renderToStaticMarkup(page);
  expect(markup).toContain("Outcome unknown. Do not refund again until it settles.");
  expect(markup).toContain("Stripe timed out");
  expect(markup).not.toContain("banner-err");
});

it("shows when the request was made and when it expires", async () => {
  const page = await ApprovalDetailPage({ params: Promise.resolve({ id: "refund-approval" }) });
  const markup = renderToStaticMarkup(page);
  const cell = (label: string) => markup.match(new RegExp(`${label}</dt><dd[^>]*>([^<]*)</dd>`))?.[1];
  expect(cell("Requested")).toMatch(/\S/);
  expect(cell("Expires")).toMatch(/\S/);
  expect(cell("Requested")).not.toBe(cell("Expires"));
});
