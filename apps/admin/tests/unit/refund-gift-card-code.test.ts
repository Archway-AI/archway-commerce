import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "../../src/app/api/admin/[...path]/route.ts";
import { ShownOnce } from "../../src/components/shown-once.tsx";
import { extractReplacementGiftCard } from "../../src/lib/shown-once.ts";

vi.mock("../../src/lib/principal.ts", () => ({
  getServerSession: async () => ({ key: "test-key", principal: { id: "p-owner", kind: "person", role: "owner", orgId: "fixture-org" } }),
  routeSession: async () => ({ key: "test-key", principal: { id: "p-owner", kind: "person", role: "owner", orgId: "fixture-org" } }),
}));

afterEach(() => vi.unstubAllGlobals());

describe("admin refund proxy carries one-time replacement gift card code (REFUNDUI1)", () => {
  const postRefund = () => POST(new Request("https://admin.example.test/api/admin/orders/ord-1/refunds", {
    method: "POST",
    headers: { origin: "https://admin.example.test", "content-type": "application/json", "idempotency-key": "idem-1" },
    body: JSON.stringify({ amountMinor: 1400, reason: "Return" }),
  }), { params: Promise.resolve({ path: ["orders", "ord-1", "refunds"] }) });

  it("preserves giftCardCode on 201 refund responses", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      refund: { id: "re_1", status: "succeeded", amountMinor: 1400, currency: "CAD" },
      order: { id: "ord-1", number: 1001 },
      allocation: [{ tender: "replacement_gift_card", giftCardId: "gc-1", lastCharacters: "9999", amountMinor: "1100" }],
      giftCardCode: "ABCD-EFGH-IJKL-9999",
    }, { status: 201, headers: { "x-governance-request": "req-1" } })));

    const res = await postRefund();
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.giftCardCode).toBe("ABCD-EFGH-IJKL-9999");
  });

  it("preserves giftCardCode on 409 Stripe rejection responses when a replacement card was issued", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      error: "Stripe rejected its share (300 minor units) of the refund.",
      userErrors: [{ field: null, message: "Stripe rejected its share (300 minor units) of the refund.", code: "INVALID" }],
      giftCardCode: "WXYZ-2345-6789-ABCD",
    }, { status: 409, headers: { "x-governance-request": "req-2" } })));

    const res = await postRefund();
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.giftCardCode).toBe("WXYZ-2345-6789-ABCD");
    expect(res.headers.get("x-governance-request")).toBe("req-2");
  });
});

describe("replacement gift card code extraction and one-time dialog display (REFUNDUI1)", () => {
  it("extracts and renders the replacement gift card code with copy control and one-time warning on 201", () => {
    const card = extractReplacementGiftCard({
      refund: { id: "re_1", status: "succeeded", amountMinor: 1400, currency: "CAD" },
      order: { id: "ord-1", number: 1001 },
      allocation: [
        { tender: "replacement_gift_card", giftCardId: "gc-1", lastCharacters: "9999", amountMinor: "1100" },
        { tender: "stripe", amountMinor: "300" },
      ],
      giftCardCode: "ABCD-EFGH-IJKL-9999",
    });
    expect(card).not.toBeNull();
    expect(card!.value).toBe("ABCD-EFGH-IJKL-9999");
    expect(card!.label).toContain("Replacement gift card code");
    expect(card!.label).toContain("11.00");
    expect(card!.warning).toMatch(/will not be shown again/i);

    const html = renderToStaticMarkup(createElement(ShownOnce, {
      label: card!.label,
      value: card!.value,
      warning: card!.warning,
      codeTestId: "replacement-gift-card-code",
      copyLabel: "Copy code",
    }));
    expect(html).toContain('data-testid="replacement-gift-card-code"');
    expect(html).toContain("ABCD-EFGH-IJKL-9999");
    expect(html).toContain("Copy code");
    expect(html).toContain('aria-label="Copy code to clipboard"');
    expect(html).toContain("It will not be shown again.");
  });

  it("extracts the replacement gift card code from a 409 Stripe refusal body", () => {
    const card = extractReplacementGiftCard({
      error: "Stripe rejected its share (300 minor units) of the refund.",
      giftCardCode: "WXYZ-2345-6789-ABCD",
    });
    expect(card).toEqual({
      field: "giftCardCode",
      label: "Replacement gift card code",
      value: "WXYZ-2345-6789-ABCD",
      warning: "Copy this code now. It will not be shown again.",
    });
  });

  it("control: returns null for refunds to a Stripe card or to a live gift card", () => {
    expect(extractReplacementGiftCard({
      refund: { id: "re_1", status: "succeeded", amountMinor: 500, currency: "USD" },
      order: { id: "ord-1", number: 1001 },
      allocation: [{ tender: "stripe", amountMinor: "500" }],
    })).toBeNull();

    expect(extractReplacementGiftCard({
      refund: { id: "re_2", status: "succeeded", amountMinor: 1200, currency: "CAD" },
      order: { id: "ord-2", number: 1002 },
      allocation: [{ tender: "gift_card", giftCardId: "gc-live", lastCharacters: "1234", amountMinor: "1200" }],
    })).toBeNull();
  });
});
