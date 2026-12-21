import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  discardConfirmCopy,
  discardOrderEdit,
  draftStatusCopy,
  openOrResumeOrderEdit,
  type OrderEditApiCaller,
} from "../../src/lib/order-edit-session.ts";
import type { CalculatedOrder } from "../../src/lib/engine-types.ts";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/orders/ord-1/edit",
  useSearchParams: () => new URLSearchParams(),
}));

import { EditOrder } from "../../src/app/(admin)/orders/[id]/edit/edit-order.tsx";

const sampleCalc: CalculatedOrder = {
  id: "sess-1",
  orderId: "ord-1",
  orderNumber: 1001,
  currency: "USD",
  lines: [],
  totals: {
    subtotalMinor: "2000",
    discountMinor: "0",
    shippingMinor: "0",
    taxMinor: "0",
    totalMinor: "2000",
    previousTotalMinor: "2000",
    paidMinor: "2000",
    differenceMinor: "0",
  },
  balance: { kind: "settled", amountMinor: "0" },
} as unknown as CalculatedOrder;

describe("Order Edit start/resume draft lifecycle and discard guard", () => {
  it("resumes an existing open edit session without creating a new draft", async () => {
    const calls: string[] = [];
    const api: OrderEditApiCaller = async <T,>(path: string, init?: { method?: string }) => {
      calls.push(`${init?.method ?? "GET"} ${path}`);
      return {
        ok: true,
        status: 200,
        data: { calculatedOrders: [sampleCalc] } as T,
        pending: null,
        error: null,
      };
    };
    const res = await openOrResumeOrderEdit(api, "ord-1");
    expect(res).toEqual({ status: "resumed", session: sampleCalc });
    expect(calls).toEqual(["GET /orders/ord-1/edit-sessions"]);
  });

  it("starts a new edit draft when no open session exists", async () => {
    const calls: string[] = [];
    const api: OrderEditApiCaller = async <T,>(path: string, init?: { method?: string }) => {
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if ((init?.method ?? "GET") === "GET") {
        return { ok: true, status: 200, data: { calculatedOrders: [] } as T, pending: null, error: null };
      }
      return { ok: true, status: 201, data: { calculatedOrder: sampleCalc } as T, pending: null, error: null };
    };
    const res = await openOrResumeOrderEdit(api, "ord-1");
    expect(res).toEqual({ status: "started", session: sampleCalc });
    expect(calls).toEqual(["GET /orders/ord-1/edit-sessions", "POST /orders/ord-1/edit-sessions"]);
  });

  it("does not report discard success when POST /edit-sessions/:id/discard fails", async () => {
    const failApi: OrderEditApiCaller = async <T,>() => ({
      ok: false,
      status: 500,
      data: null as T | null,
      pending: null,
      error: "Could not discard draft.",
    });
    const failed = await discardOrderEdit(failApi, "sess-1");
    expect(failed).toEqual({ kind: "error", message: "Could not discard draft." });

    const okApi: OrderEditApiCaller = async <T,>() => ({
      ok: true,
      status: 200,
      data: { discarded: true } as T,
      pending: null,
      error: null,
    });
    const ok = await discardOrderEdit(okApi, "sess-1");
    expect(ok).toEqual({ kind: "ok" });
  });

  it("provides distinct visible copy for started vs resumed drafts explaining Back vs Discard", () => {
    const started = draftStatusCopy("started");
    const resumed = draftStatusCopy("resumed");
    expect(started?.heading).toContain("Edit draft started");
    expect(started?.detail).toContain("Discard");
    expect(resumed?.heading).toContain("Resumed open edit draft");
    expect(resumed?.detail).toContain("Discard");
  });

  it("renders draft status region and disables Discard while the session is still loading", () => {
    const html = renderToStaticMarkup(
      createElement(EditOrder, {
        orderId: "ord-1",
        orderNumber: 1001,
        currency: "USD",
        email: "ada@example.com",
        cancelled: false,
      }),
    );
    expect(html).toContain('data-testid="edit-draft-status"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Discard<\/button>/);
  });
});

describe("discardConfirmCopy", () => {
  it("names who started a resumed draft and warns it may be another staff member's work", () => {
    const copy = discardConfirmCopy("resumed", "Ann Lee");
    expect(copy).toContain("started by Ann Lee");
    expect(copy).toContain("another staff member");
    expect(copy).toContain("can't be undone");
  });
  it("leaves the name out when the draft carries none", () => {
    expect(discardConfirmCopy("resumed", "  ")).not.toContain("started by");
  });
  it("speaks of this edit for a draft started on this page", () => {
    expect(discardConfirmCopy("started", "Ann Lee")).toBe("This deletes this edit draft and every change staged in it. This can't be undone.");
  });
});
