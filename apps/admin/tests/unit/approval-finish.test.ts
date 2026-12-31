import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { interpretApprovalExecution } from "../../src/lib/approval-execution.ts";
import type { ApprovalItem } from "../../src/lib/engine-types.ts";
import { canExecuteApproval } from "../../src/lib/format.ts";

vi.mock("../../src/app/(admin)/approvals/review-panel.tsx", () => ({
  ReviewPanel: ({ children }: { children: React.ReactNode }) => children,
  DecisionActions: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("next/navigation", () => ({ usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("../../src/lib/principal.ts", () => ({
  requireServerSession: async () => ({
    key: "staff-key",
    principal: { id: "owner-2", kind: "person", role: "owner", name: "Second Owner", orgId: "org-1", orgName: "Shop", currency: "CAD", timezone: "UTC" },
  }),
}));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: async () => "UTC" }));
vi.mock("../../src/lib/engine.ts", () => ({
  engineOrgFetch: async (_session: unknown, path: string) => ({
    ok: true,
    data: path === "/gift-cards/card-1" ? {
      giftCard: { id: "card-1", lastCharacters: "1234", enabled: true, version: 1 }, canReissueCode: true,
    } : {
      approval: {
        id: "req-unknown-1",
        action: "cm.payment.refund",
        status: "outcome_unknown",
        level: 2,
        reason: "Refund",
        movesMoney: true,
        executor: "commerce",
        approval: "auto",
        requester: { id: "owner-1", display: "Olive Owner", kind: "person" },
        approverId: null,
        decisionNote: null,
        decidedAt: null,
        params: { idOrNumber: "1001", amountMinor: 1400, reason: "Return" },
        outcome: { unknown: true, reason: "Stripe timed out" },
        createdAt: "2026-12-07T13:00:00Z",
        expiresAt: "2026-12-14T13:00:00Z",
        ...(path.endsWith("/failed") ? {
          id: "failed", status: "failed", approverId: "staff", outcome: { ok: false, error: "Payment refused" },
        } : {}),
        ...(path.endsWith("/reissue") ? {
          id: "reissue", action: "cm.giftcard.reissue_code", status: "approved", params: { id: "card-1" },
          requester: { id: "owner-2", display: "Second Owner", kind: "person" },
        } : {}),
      },
    },
  }),
}));

import ApprovalDetailPage from "../../src/app/(admin)/approvals/[id]/page.tsx";

describe("approvals page Finish control for unfinished requests (REFUNDUI1)", () => {
  it.each(["approve", "execute"] as const)("shows only replacement refund codes on %s", (verb) => {
    const approval: ApprovalItem = {
      id: "request", action: "cm.payment.refund", status: "executed", level: 1,
      reason: "Test", movesMoney: true, executor: "commerce", approval: "person",
      requester: { id: "owner", kind: "person", display: "Owner" },
      approverId: "staff", decisionNote: null, decidedAt: null, params: {},
      outcome: { ok: true }, createdAt: "", expiresAt: "",
    };
    const result = { status: 200, body: { giftCardCode: "fixture-code", clientSecret: "fixture-secret", key: "fixture-key" } };
    const view = (action: string) => interpretApprovalExecution(verb, {
      ok: true, error: null, data: { approval: { ...approval, action }, result },
    });
    expect(view("cm.payment.refund").onceValues.map((v) => v.field)).toEqual(["giftCardCode"]);
    for (const action of ["cm.app.rotate_secret", "cm.key.mint", "cm.gift_card.issue", "cm.customers.data_request"]) {
      const other = view(action);
      expect(other.onceValues).toEqual([]);
      expect(other.summaryRows).toEqual([]);
    }
    const privateRecord = interpretApprovalExecution(verb, {
      ok: true, error: null, data: {
        approval: { ...approval, action: "cm.customers.data_request" },
        result: { status: 200, body: { requestId: "record", customer: { email: "private@example.test" } }, onceFields: ["customer"] },
      },
    });
    expect(privateRecord.summaryRows).toEqual([{ label: "Request id", value: "record" }]);
    expect(privateRecord.onceValues).toEqual([]);
  });

  it("renders a Finish control for a second person viewing an outcome_unknown request", async () => {
    const page = await ApprovalDetailPage({ params: Promise.resolve({ id: "req-unknown-1" }) });
    const markup = renderToStaticMarkup(createElement("div", null, page));
    expect(markup).toContain('data-testid="finish-approval"');
    expect(markup).toContain("Finish");
    expect(markup).not.toContain("Decision unavailable");
  });

  it("sends an approved reissue to the gift card where the requester can receive the code", async () => {
    const page = await ApprovalDetailPage({ params: Promise.resolve({ id: "reissue" }) });
    const markup = renderToStaticMarkup(createElement("div", null, page));
    expect(markup).toContain('href="/gift-cards/card-1?approval=reissue#reissue-code"');
    expect(markup).not.toContain('data-testid="finish-approval"');
  });

  it("allows any person (requester or second person) to finish Commerce-executed approved/outcome_unknown requests, and blocks Base/agent/shared-token/ended", () => {
    const owner = { id: "owner-1", kind: "person" as const, role: "owner" as const };
    const staff = { id: "staff-2", kind: "person" as const, role: "staff" as const };
    const agent = { id: "agent-1", kind: "agent" as const, role: "agent" as const };
    const shared = { id: "shared", kind: "person" as const, role: "staff" as const, sharedToken: true };

    expect(canExecuteApproval(staff, { status: "outcome_unknown", executor: "commerce" }).allowed).toBe(true);
    expect(canExecuteApproval(owner, { status: "outcome_unknown", executor: "commerce" }).allowed).toBe(true);
    expect(canExecuteApproval(staff, { status: "approved", executor: "commerce" }).allowed).toBe(true);
    expect(canExecuteApproval(staff, { status: "outcome_unknown", executor: "base" }).allowed).toBe(false);
    expect(canExecuteApproval(staff, { status: "pending", executor: "commerce" }).allowed).toBe(false);
    expect(canExecuteApproval(staff, { status: "executed", executor: "commerce" }).allowed).toBe(false);
    expect(canExecuteApproval(agent, { status: "outcome_unknown", executor: "commerce" }).allowed).toBe(false);
    expect(canExecuteApproval(shared, { status: "outcome_unknown", executor: "commerce" }).allowed).toBe(false);
  });

  it("extracts result.body and replacement giftCardCode once on /execute success and on /execute Stripe rejection", () => {
    const executed = interpretApprovalExecution("execute", {
      ok: true,
      error: null,
      data: {
        approval: {
          id: "req-1",
          action: "cm.payment.refund",
          status: "executed",
          level: 2,
          reason: "Refund",
          movesMoney: true,
          executor: "commerce",
          approval: "policy",
          requester: { id: "owner-1", kind: "person", display: "Olive Owner" },
          approverId: null,
          decisionNote: null,
          decidedAt: null,
          params: {},
          outcome: { ok: true },
          createdAt: "2026-12-07T13:00:00Z",
          expiresAt: "2026-12-14T13:00:00Z",
        },
        result: {
          status: 201,
          body: {
            refund: { id: "re_1", status: "succeeded", amountMinor: 1400, currency: "CAD" },
            order: { id: "ord-1", number: 1001 },
            allocation: [
              { tender: "replacement_gift_card", giftCardId: "gc-1", lastCharacters: "9999", amountMinor: "1100" },
              { tender: "stripe", amountMinor: "300" },
            ],
            giftCardCode: "ABCD-EFGH-IJKL-9999",
          },
        },
      },
    });
    expect(executed.feedback).toEqual({ kind: "ok", message: "Request finished." });
    expect(executed.finished).toBe(true);
    expect(executed.onceValues).toHaveLength(1);
    expect(executed.onceValues[0]!.value).toBe("ABCD-EFGH-IJKL-9999");
    expect(executed.onceValues[0]!.warning).toMatch(/will not be shown again/i);
    expect(executed.summaryRows.some((r) => r.value.includes("#1001"))).toBe(true);
    expect(executed.summaryRows.some((r) => r.value.includes("ABCD-EFGH-IJKL-9999"))).toBe(false);

    const rejected = interpretApprovalExecution("execute", {
      ok: true,
      error: null,
      data: {
        approval: {
          id: "req-2",
          action: "cm.payment.refund",
          status: "failed",
          level: 2,
          reason: "Refund",
          movesMoney: true,
          executor: "commerce",
          approval: "policy",
          requester: { id: "owner-1", kind: "person", display: "Olive Owner" },
          approverId: null,
          decisionNote: null,
          decidedAt: null,
          params: {},
          outcome: { ok: false, error: "The action conflicts with the current state of the shop." },
          createdAt: "2026-12-07T13:00:00Z",
          expiresAt: "2026-12-14T13:00:00Z",
        },
        result: {
          status: 409,
          body: {
            error: "Stripe rejected its share (300 minor units) of the refund.",
            giftCardCode: "WXYZ-2345-6789-ABCD",
          },
        },
      },
    });
    expect(rejected.feedback).toEqual({ kind: "error", message: "Stripe rejected its share (300 minor units) of the refund." });
    expect(rejected.finished).toBe(true);
    expect(rejected.onceValues).toHaveLength(1);
    expect(rejected.onceValues[0]!.value).toBe("WXYZ-2345-6789-ABCD");
  });

  it("keeps Finish available when /execute stays outcome_unknown, and shows no code on control card/live-gift-card refunds", () => {
    const stillUnknown = interpretApprovalExecution("execute", {
      ok: true,
      error: null,
      data: {
        approval: {
          id: "req-3",
          action: "cm.payment.refund",
          status: "outcome_unknown",
          level: 2,
          reason: "Refund",
          movesMoney: true,
          executor: "commerce",
          approval: "policy",
          requester: { id: "owner-1", kind: "person", display: "Olive Owner" },
          approverId: null,
          decisionNote: null,
          decidedAt: null,
          params: {},
          outcome: { unknown: true, reason: "Stripe timed out again" },
          createdAt: "2026-12-07T13:00:00Z",
          expiresAt: "2026-12-14T13:00:00Z",
        },
      },
    });
    expect(stillUnknown.feedback.kind).toBe("unknown");
    expect(stillUnknown.finished).toBe(false);
    expect(stillUnknown.onceValues).toEqual([]);

    const cardOnly = interpretApprovalExecution("execute", {
      ok: true,
      error: null,
      data: {
        approval: {
          id: "req-4",
          action: "cm.payment.refund",
          status: "executed",
          level: 2,
          reason: "Refund",
          movesMoney: true,
          executor: "commerce",
          approval: "policy",
          requester: { id: "owner-1", kind: "person", display: "Olive Owner" },
          approverId: null,
          decisionNote: null,
          decidedAt: null,
          params: {},
          outcome: { ok: true },
          createdAt: "2026-12-07T13:00:00Z",
          expiresAt: "2026-12-14T13:00:00Z",
        },
        result: {
          status: 201,
          body: {
            refund: { id: "re_card", status: "succeeded", amountMinor: 500, currency: "USD" },
            order: { id: "ord-4", number: 1004 },
            allocation: [{ tender: "stripe", amountMinor: "500" }],
          },
        },
      },
    });
    expect(cardOnly.feedback).toEqual({ kind: "ok", message: "Request finished." });
    expect(cardOnly.onceValues).toEqual([]);
    expect(cardOnly.summaryRows.some((r) => r.value.includes("Card (Stripe)"))).toBe(true);
  });
});

it("shows the reservation exception next to the matching approved reissue", async () => {
  const { default: GiftCardPage } = await import("../../src/app/(admin)/gift-cards/[id]/page.tsx");
  const page = await GiftCardPage({ params: Promise.resolve({ id: "card-1" }), searchParams: Promise.resolve({ approval: "reissue" }) });
  const markup = renderToStaticMarkup(page);
  expect(markup).toContain("Checkouts that already reserved gift card funds can still complete");
  expect(markup).toContain("Finish code reissue");
});

it("keeps the approval after a failed refund without offering another decision", async () => {
  const html = renderToStaticMarkup(await ApprovalDetailPage({ params: Promise.resolve({ id: "failed" }) }));
  expect(html).toMatch(/Failed.*Refund failed.*The approval is saved.*Payment refused/s);
  expect(html).not.toContain(">Approved<");
  expect(html).not.toContain('id="decision-note"');
});

it("does not infer rejection from a successful transport response", () => {
  expect(interpretApprovalExecution("reject", { ok: true, data: {}, error: null }).feedback.kind).toBe("unknown");
});

it("shows the recorded decision separately from the failed run in the review panel", async () => {
  const { ApprovalReview } = await import("../../src/app/(admin)/approvals/[id]/approval-review.tsx");
  const html = renderToStaticMarkup(await ApprovalReview({ id: "failed", closeHref: "/approvals" }));
  expect(html).toMatch(/Approved.*Full review.*Refund failed.*The approval is saved.*Payment refused/s);
  expect(html).not.toContain('id="decision-note"');
});
