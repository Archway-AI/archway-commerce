import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import FinancePage from "../../src/app/(admin)/finance/page.tsx";
import { attachmentProblem } from "../../src/app/(admin)/finance/disputes/[disputeId]/evidence-form.tsx";
import { proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";
import DisputePage from "../../src/app/(admin)/finance/disputes/[disputeId]/page.tsx";
import DisputesPage from "../../src/app/(admin)/finance/disputes/page.tsx";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";
import type { FinanceDispute } from "../../src/lib/engine-types.ts";
import { financeRead } from "../../src/lib/finance-reads.ts";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/finance/disputes",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: async () => ({ principal: { id: "owner" } }) }));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: async () => "UTC" }));
vi.mock("../../src/lib/views.ts", () => ({ savedViewsFor: async () => [] }));
vi.mock("../../src/lib/finance-reads.ts", () => ({ financeRead: vi.fn() }));

const dispute: FinanceDispute = {
  id: "gid://shopify/ShopifyPaymentsDispute/42",
  stripeDisputeId: null,
  stripeDashboardUrl: null,
  order: null,
  amount: { amount: "12.50", currencyCode: "USD" },
  type: "CHARGEBACK",
  status: "NEEDS_RESPONSE",
  reasonDetails: { reason: "fraudulent", networkReasonCode: null },
  initiatedAt: "2026-12-01T12:00:00Z",
  evidenceDueBy: null,
  evidenceSentOn: null,
  finalizedOn: null,
};

async function detail(fields: Partial<FinanceDispute>) {
  vi.mocked(financeRead).mockResolvedValueOnce({ kind: "ok", data: { dispute: { ...dispute, ...fields } } });
  const element = await DisputePage({ params: Promise.resolve({ disputeId: dispute.id }) });
  return renderToStaticMarkup(createElement(TooltipProvider, null, element));
}

describe("Finance disputes", () => {
  it("links to open disputes from Finance even without Stripe", async () => {
    vi.mocked(financeRead).mockResolvedValueOnce({ kind: "ok", data: { configured: false, disputes: { open: 2, total: 4 } } });
    const element = await FinancePage({ searchParams: Promise.resolve({}) });
    const out = renderToStaticMarkup(createElement(TooltipProvider, null, element));
    expect(out).toContain('href="/finance/disputes?status=NEEDS_RESPONSE"');
    expect(out).toContain("4 in total");
  });

  it("uses a GID for navigation even when a provider reference matches a legacy ID", async () => {
    const disputes = [
      { ...dispute, paymentProvider: "adyen", providerDisputeId: "8826123456789012" },
      { ...dispute, id: "gid://shopify/ShopifyPaymentsDispute/8826123456789012", stripeDisputeId: "dp_1" },
    ];
    vi.mocked(financeRead).mockResolvedValueOnce({ kind: "ok", data: { disputes, nextCursor: null, configured: false } });
    const element = await DisputesPage({ searchParams: Promise.resolve({}) });
    const list = renderToStaticMarkup(createElement(TooltipProvider, null, element));
    expect(list).toContain(`href="/finance/disputes/${encodeURIComponent(dispute.id)}"`);
    for (const text of ["Adyen", "Stripe", "dp_1", "8826123456789012"]) expect(list).toContain(`>${text}<`);
    await detail(disputes[0]!);
    expect(financeRead).toHaveBeenLastCalledWith(expect.anything(), `disputes/${encodeURIComponent(dispute.id)}`);

    // Next.js passes dynamic route segments with encoded slashes still percent-encoded; the page must not double-encode them.
    vi.mocked(financeRead).mockResolvedValueOnce({ kind: "ok", data: { dispute: disputes[0]! } });
    await DisputePage({ params: Promise.resolve({ disputeId: encodeURIComponent(dispute.id) }) });
    expect(financeRead).toHaveBeenLastCalledWith(expect.anything(), `disputes/${encodeURIComponent(dispute.id)}`);
  });

  it.each(["adyen", "braintree", "paypal"] as const)("shows the enabled %s form", async paymentProvider => {
    const out = await detail({ paymentProvider, canSubmitEvidence: true });
    expect(out).toContain("Review evidence");
    expect(out).toContain(paymentProvider === "adyen" ? "to Adyen" : paymentProvider === "paypal" ? "to PayPal" : "to Braintree");
    expect(out.includes("image/png")).toBe(paymentProvider !== "adyen");
  });

  it("directs PayPal merchants to the Resolution Center when evidence is unavailable", async () => {
    const out = await detail({ paymentProvider: "paypal", providerDisputeId: "PP-R-12345", canSubmitEvidence: false });
    expect(out).toContain("PayPal Resolution Center");
    expect(out).not.toContain("Review evidence");
  });

  it("keeps the Stripe action for older responses", async () => {
    const url = "https://dashboard.stripe.com/test/disputes/dp_1";
    const out = await detail({ stripeDisputeId: "dp_1", stripeDashboardUrl: url });
    expect(out).toContain("dp_1 · Opened");
    expect(out).toContain("Evidence is submitted in Stripe");
    expect(out).toContain("Respond in Stripe");
    expect(out).toContain(`href="${url}"`);
    expect(out).not.toContain("Fraud guarantee");
  });

  it.each([["braintree", "Braintree"], ["adyen", "Adyen"], ["nmi", "NMI"]] as const)(
    "names the %s dashboard without inventing a deep link", async (paymentProvider, label) => {
      const out = await detail({ paymentProvider, providerDisputeId: "case-123", providerDashboardUrl: null });
      expect(out).toContain("case-123 · Opened");
      expect(out).toContain(`>${label}<`);
      expect(out).toContain(`Evidence is submitted in your ${label} dashboard`);
      expect(out).not.toContain("Stripe");
      expect(out).not.toContain("finance.dispute.respond");
    },
  );

  it.each([
    ["submitted", "Claim submitted"],
    ["won", "Claim won"],
    ["lost", "Claim lost"],
  ] as const)("keeps a %s guarantee claim separate from the closed dispute", async (guaranteeStatus, label) => {
    const out = await detail({
      paymentProvider: "adyen", status: "ACCEPTED",
      providerDashboardUrl: "https://example.test/dashboard",
      fraudGuarantee: { provider: "signifyd", guaranteeStatus, claimId: "claim-123" },
    });
    expect(out).toContain("42 · Opened");
    expect(out).toContain("View in Adyen");
    expect(out).toContain("Accepted");
    expect(out).toContain("Fraud guarantee");
    expect(out).toContain(`Signifyd · ${label} · claim-123`);
    expect(out).not.toContain("dispute-banner");
  });

  it("prefills tracking for eligible disputes and requires confirmation of the actual shipment date", async () => {
    const out = await detail({
      canSubmitEvidence: true, paymentProvider: "stripe",
      suggestedFulfillment: { shippingCarrier: "UPS", shippingTrackingNumber: "TRACK-456", suggestedShippingDate: "2026-11-25T09:00:00Z" },
    });
    for (const text of ["UPS", "TRACK-456", "2026-11-25", "actual shipment date", "Review evidence",
      "Product description", "Customer communication", "Additional evidence", "4.5 MiB total"]) expect(out).toContain(text);
    expect(out).toMatch(/type="checkbox" required/);
    expect(out).not.toContain("Confirm and submit");
    expect(out).not.toContain("Evidence is submitted in Stripe");
  });

  it("hides the form after submission, during review or without evidence access", async () => {
    for (const fields of [
      { canSubmitEvidence: true, evidenceSentOn: "2026-12-01T12:00:00Z", evidenceSubmissionCount: 1 },
      { canSubmitEvidence: true, status: "UNDER_REVIEW" },
      { canSubmitEvidence: false },
    ] as const) {
      const out = await detail(fields);
      expect(out).not.toContain("Review evidence");
      if ("evidenceSentOn" in fields) {
        expect(out).toContain("Evidence sent on");
        expect(out).not.toContain("Not sent");
        expect(out).not.toContain("needs a response");
      }
    }
  });

  it("enforces per-file and combined limits before preparing a submission", () => {
    const file = (size: number) => ({ type: "application/pdf", size });
    const mib = 1024 * 1024;
    expect(attachmentProblem([file(4 * mib), file(mib / 2)])).toBe("");
    expect(attachmentProblem([file(4 * mib), file(mib / 2 + 1)])).toContain("4.5 MiB");
    expect(attachmentProblem([file(4 * mib + 1)])).toContain("4 MiB");
    expect(attachmentProblem(Array(6).fill(file(1)))).toContain("five");
    expect(attachmentProblem([{ size: 5, type: "text/plain" }])).toContain("PDF");
  });

  it("limits the finance proxy exception to person submissions for a dispute GID", () => {
    const path = ["finance", "disputes", dispute.id, "evidence"];
    for (const role of ["owner", "staff"]) expect(proxyPathProblem(path, "POST", role)).toBeNull();
    for (const role of ["agent", undefined]) expect(proxyPathProblem(path, "POST", role)).toBeTruthy();
    expect(proxyPathProblem(path, "GET", "owner")).toBeTruthy();
    expect(proxyPathProblem(["finance", "disputes", dispute.id + "/../other", "evidence"], "POST", "owner")).toBeTruthy();
  });

  it("hides unsafe provider links and shows an order guarantee without a claim", async () => {
    const out = await detail({
      paymentProvider: "nmi", providerDashboardUrl: "javascript:alert(1)",
      fraudGuarantee: { provider: "nofraud", guaranteeStatus: "approved", claimId: null },
    });
    expect(out).toContain("NoFraud · Approved");
    expect(out).not.toContain("Claim null");
    expect(out).not.toContain("finance.dispute.respond");
  });
});
