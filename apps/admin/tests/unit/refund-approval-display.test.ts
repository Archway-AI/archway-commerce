import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import ApprovalDetailPage from "../../src/app/(admin)/approvals/[id]/page.tsx";
import ApprovalsPage from "../../src/app/(admin)/approvals/page.tsx";
import type { IndexRow } from "../../src/components/index-table.tsx";
import { interpretApprovalExecution } from "../../src/lib/approval-execution.ts";
import type { ApprovalItem } from "../../src/lib/engine-types.ts";

const order = "01a116e0-948a-74cd-9220-000000002131";
const request: ApprovalItem = {
  id: "request", action: "cm.payment.refund", status: "pending", movesMoney: true, level: 2,
  reason: "Second person required for refunds above the store limit", executor: "commerce",
  requester: { id: "a", kind: "person", display: "Requester" }, approval: null,
  approverId: null, decisionNote: null, decidedAt: null, params: {}, outcome: null,
  createdAt: "2026-12-07T13:00:00Z", expiresAt: "2026-12-14T13:00:00Z",
};
let current: ApprovalItem;
vi.mock("../../src/lib/principal.ts", () => ({
  requireServerSession: async () => ({ principal: { id: "b", kind: "person", role: "owner" } }),
}));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: async () => "UTC" }));
vi.mock("../../src/lib/views.ts", () => ({ savedViewsFor: async () => [] }));
vi.mock("../../src/lib/engine.ts", () => ({
  engineOrgFetch: async () => ({ ok: true, data: { approval: current, approvals: [current] } }),
}));
vi.mock("../../src/app/(admin)/approvals/approval-decision.tsx", () => ({ ApprovalDecision: () => null }));
vi.mock("../../src/components/settings-screen.tsx", () => ({
  SettingsFrame: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../src/components/index-table.tsx", () => ({
  IndexTable: ({ rows }: { rows: IndexRow[] }) => rows[0]?.cells.action,
}));

async function detail(data: Partial<ApprovalItem>) {
  current = { ...request, ...data };
  return renderToStaticMarkup(await ApprovalDetailPage({ params: Promise.resolve({ id: current.id }) }));
}

it("shows both reasons, order, shipping and actual unit count, without dumping private details", async () => {
  const html = await detail({ params: {
    idOrNumber: order, orderId: order, reason: "Arrived <chipped>", note: "Batch 118",
    notify: false, amountMinor: 2400, currency: "USD", shipping: { amountMinor: 0 },
    refundLineItems: [{ quantity: "3" }], transactions: [{ orderId: order, parentId: "private-ref" }],
    giftCardCode: "private-code", extra: { token: "private-field" },
  } });
  for (const text of [request.reason, "Arrived &lt;chipped&gt;", "Batch 118", "$24.00", "$0.00", "3 units on 1 line", `href="/orders/${order}"`]) {
    expect(html).toContain(text);
  }
  expect(html).not.toMatch(/private-|Approval saved|Refund failed|<chipped>/);
});

it.each([
  {}, { orderId: order }, { idOrNumber: "1234" }, { idOrNumber: order + "?other" },
  { idOrNumber: order, orderId: "other" }, { idOrNumber: order, transactions: [{ orderId: "other" }] },
])("withholds unsupported or conflicting order link for %j", async (params) => {
  const html = await detail({ params });
  expect(html).toContain("Order link unavailable");
  expect(html).not.toContain('href="/orders/');
});

it("does not turn an absent or invalid refund amount into a zero on the list or detail", async () => {
  for (const amountMinor of [undefined, 0, -1, "2.50", Number.MAX_SAFE_INTEGER + 1]) {
    expect(await detail({ params: { amountMinor, currency: "USD" } })).toContain("Amount unavailable");
    expect(renderToStaticMarkup(await ApprovalsPage({ searchParams: Promise.resolve({}) }))).toContain("Amount unavailable");
  }
});

it("keeps refund status, staff decision and reported failure separate after reopening", async () => {
  const html = await detail({
    approval: "person", status: "failed", decisionNote: "Checked", outcome: { ok: false, error: "Card declined" },
    params: { amountMinor: 1250, processReturn: { returnLineItems: [{ quantity: 1 }], token: "private" } },
  });
  for (const text of ["Approval saved.", "Checked", "Refund failed.", "Card declined", "Part may have gone through.",
    "1 unit on 1 line", "1,250 minor units (currency not recorded)"]) expect(html).toContain(text);
  expect(html).not.toMatch(/private|Done\.|\$12/);
  const missing = await detail({ status: "failed", decidedAt: request.createdAt });
  expect(missing).toContain("Refund failed.");
  expect(missing).not.toContain("Approval saved");
});

it("keeps unknown status distinct even when the outcome payload is absent", async () => {
  const approval: ApprovalItem = { ...request, status: "outcome_unknown", approval: "person" };
  const warning = "Outcome unknown. Do not refund again until it settles.";
  expect(await detail(approval)).toContain(warning);
  const view = interpretApprovalExecution("execute", { ok: true, error: null, data: { approval } });
  expect(view.feedback).toEqual({ kind: "unknown", message: warning });
  expect(view.finished).toBe(false);
});

it("keeps a refusal visible beside the recorded decision and never repeats a one-time code", () => {
  const body = { error: "Card share declined", giftCardCode: "private-code", extra: { receipt: "private-value" } };
  for (const [source, decision] of [["person", "Approval saved."], ["policy", "Approved by policy."], ["self_owner", "Owner approval saved."]] as const) {
    const approval: ApprovalItem = { ...request, approval: source, status: "failed" };
    const view = interpretApprovalExecution("approve", {
      ok: true, error: null, data: { approval, result: { status: 409, body } },
    });
    expect(view.feedback).toEqual({ kind: "error", message: body.error });
    expect(view.onceValues[0]?.value).toBe(body.giftCardCode);
    expect(view.summaryRows).toEqual([{ label: "Refund result", value: expect.stringContaining(decision + " Refund failed.") }]);
    expect(JSON.stringify(view.summaryRows)).not.toContain("private");
    expect(view.finished).toBe(true);
  }
});

it.each([
  ["CAD", "11.00"], [undefined, "1,100 minor units (currency not recorded)"], ["KWD", "1,100 minor units (currency scale unavailable)"],
])("does not guess the scale in the result, allocation or replacement label for %s", (currency, expected) => {
  const body = {
    refund: { amountMinor: 1100, currency }, allocation: [{ tender: "replacement_gift_card", amountMinor: "1100" }],
    giftCardCode: "private-code",
  };
  const view = interpretApprovalExecution("execute", {
    ok: true, error: null, data: { approval: { ...request, status: "executed" }, result: { status: 201, body } },
  });
  expect(view.onceValues[0]?.label).toContain(expected);
  expect(view.summaryRows).toHaveLength(2);
  for (const row of view.summaryRows) expect(row.value).toContain(expected);
});
