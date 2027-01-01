import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";
import {
  buildUpdateGiftCardBody,
  formatGiftCardMoney,
  formatLedgerDelta,
  ledgerKindLabel,
  validateIssueGiftCardInput,
} from "../../src/app/(admin)/gift-cards/gift-card-model.ts";

const { read, session, notFound } = vi.hoisted(() => ({
  read: vi.fn(),
  session: vi.fn(),
  notFound: vi.fn(() => { throw new Error("NEXT_NOT_FOUND"); }),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/gift-cards",
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  notFound,
}));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: session }));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: async () => "UTC" }));
vi.mock("../../src/lib/views.ts", () => ({ savedViewsFor: async () => [] }));

const GiftCardsPage = (await import("../../src/app/(admin)/gift-cards/page.tsx")).default;
const GiftCardPage = (await import("../../src/app/(admin)/gift-cards/[id]/page.tsx")).default;

const CARD_ID = "0190f5a2-5555-7222-8333-944455556666";

beforeEach(() => {
  read.mockReset();
  notFound.mockClear();
  session.mockResolvedValue({
    key: "k",
    principal: { id: "owner-1", kind: "person", role: "owner", name: "Owner", orgId: "org-1", orgName: "Fieldwork Goods", currency: "USD" },
  });
});

describe("Gift card validation and formatting helpers", () => {
  const now = new Date("2026-12-15T12:00:00.000Z");

  it("validates issue amounts with currency minor-unit precision (2-decimal USD and 0-decimal JPY)", () => {
    expect(validateIssueGiftCardInput({ amountText: "25", currency: "USD", expiresOn: "2027-06-30", note: "  VIP credit  ", now })).toEqual({
      ok: true,
      minor: 2500,
      body: { initialValue: "25.00", expiresOn: "2027-06-30", note: "VIP credit" },
    });

    expect(validateIssueGiftCardInput({ amountText: "5000", currency: "JPY", expiresOn: "", note: "", now })).toEqual({
      ok: true,
      minor: 5000,
      body: { initialValue: "5000" },
    });

    const badDecimals = validateIssueGiftCardInput({ amountText: "10.5", currency: "JPY", expiresOn: "", note: "", now });
    expect(badDecimals.ok).toBe(false);
    if (!badDecimals.ok) expect(badDecimals.field).toBe("initialValue");

    const zero = validateIssueGiftCardInput({ amountText: "0", currency: "USD", expiresOn: "", note: "", now });
    expect(zero.ok).toBe(false);

    const pastExpiry = validateIssueGiftCardInput({ amountText: "25.00", currency: "USD", expiresOn: "2026-12-14", note: "", now });
    expect(pastExpiry.ok).toBe(false);
    if (!pastExpiry.ok) expect(pastExpiry.field).toBe("expiresOn");
  });

  it("builds minimal PATCH payloads for note and expiresOn changes and refuses unchanged edits", () => {
    expect(buildUpdateGiftCardBody({
      currentExpiresOn: "2027-01-31",
      currentNote: "Initial",
      expiresOn: "2027-01-31",
      note: "Initial",
      version: 2,
    })).toEqual({ ok: false, error: "No changes to save." });

    expect(buildUpdateGiftCardBody({
      currentExpiresOn: "2027-01-31",
      currentNote: "Initial",
      expiresOn: "",
      note: "Updated note",
      version: 2,
    })).toEqual({
      ok: true,
      body: { expectedVersion: 2, expiresOn: null, note: "Updated note" },
    });
  });

  it("formats gift card ledger deltas, amounts, and activity labels", () => {
    expect(formatGiftCardMoney({ amount: "45.50", currencyCode: "USD" })).toBe("$45.50");
    expect(formatLedgerDelta({ amount: "50.00", currencyCode: "USD" })).toBe("+$50.00");
    expect(formatLedgerDelta({ amount: "-4.50", currencyCode: "USD" })).toBe("-$4.50");
    expect(ledgerKindLabel("issue")).toBe("Issued");
    expect(ledgerKindLabel("redeem")).toBe("Redeemed");
  });
});

describe("Gift cards list and detail pages", () => {
  it("renders the Issue gift card primary action on /gift-cards without an h1", async () => {
    read.mockResolvedValue({
      ok: true,
      data: {
        giftCards: [
          {
            id: CARD_ID,
            lastCharacters: "7K9P",
            balance: { amount: "35.00", currencyCode: "USD" },
            initialValue: { amount: "50.00", currencyCode: "USD" },
            enabled: true,
            expired: false,
            expiresOn: "2027-12-31",
            version: 2,
          },
        ],
        pageInfo: { hasNextPage: false, nextCursor: null },
      },
    });

    const out = html(createElement(TooltipProvider, null, await GiftCardsPage({ searchParams: Promise.resolve({}) })));
    expect(out).not.toContain("<h1");
    expect(out).toContain("Issue gift card");
    expect(out).toContain('data-archway-action="cm.gift_card.issue"');
    expect(out).toContain("Gift card ending 7K9P");
    expect(out).toContain("$35.00");
    expect(out).toContain("$50.00");
  });

  it("renders full gift card summary, expiry/note editor, disable button, reissue panel, and transaction ledger", async () => {
    read.mockResolvedValue({
      ok: true,
      data: {
        giftCard: {
          id: CARD_ID,
          lastCharacters: "7K9P",
          maskedCode: "•••• •••• •••• 7K9P",
          balance: { amount: "35.00", currencyCode: "USD" },
          initialValue: { amount: "50.00", currencyCode: "USD" },
          enabled: true,
          expired: false,
          expiresOn: "2027-12-31",
          note: "VIP customer credit",
          deactivatedAt: null,
          heldForOrder: null,
          createdAt: "2026-12-01T10:00:00.000Z",
          updatedAt: "2026-12-05T14:30:00.000Z",
          version: 3,
        },
        ledger: [
          {
            id: "led-1",
            kind: "issue",
            amount: { amount: "50.00", currencyCode: "USD" },
            balanceAfter: { amount: "50.00", currencyCode: "USD" },
            ref: { type: "gov_request", id: "req-100" },
            createdAt: "2026-12-01T10:00:00.000Z",
          },
          {
            id: "led-2",
            kind: "redeem",
            amount: { amount: "-15.00", currencyCode: "USD" },
            balanceAfter: { amount: "35.00", currencyCode: "USD" },
            ref: { type: "order", id: "ord-200" },
            createdAt: "2026-12-05T14:30:00.000Z",
          },
        ],
        canReissueCode: true,
      },
    });

    const out = html(await GiftCardPage({
      params: Promise.resolve({ id: CARD_ID }),
      searchParams: Promise.resolve({}),
    }));

    expect(out).not.toContain("<h1");
    expect(out).toContain("Current balance");
    expect(out).toContain("$35.00");
    expect(out).toContain("Initial value");
    expect(out).toContain("$50.00");
    expect(out).toContain("•••• •••• •••• 7K9P");
    expect(out).toContain("VIP customer credit");
    expect(out).toContain('data-archway-action="cm.gift_card.update"');
    expect(out).toContain('data-archway-action="cm.gift_card.disable"');
    expect(out).toContain("Disable card");
    expect(out).toContain('data-archway-action="cm.giftcard.reissue_code"');
    expect(out).toContain("Transaction ledger");
    expect(out).toContain("Issued");
    expect(out).toContain("Redeemed");
    expect(out).toContain("+$50.00");
    expect(out).toContain("-$15.00");
    expect(out).toContain("order:ord-200");
  });

  it("hides the Disable card panel once the gift card is already disabled", async () => {
    read.mockResolvedValue({
      ok: true,
      data: {
        giftCard: {
          id: CARD_ID,
          lastCharacters: "9999",
          maskedCode: "•••• •••• •••• 9999",
          balance: { amount: "10.00", currencyCode: "USD" },
          initialValue: { amount: "10.00", currencyCode: "USD" },
          enabled: false,
          expired: false,
          expiresOn: null,
          note: null,
          deactivatedAt: "2026-12-10T09:00:00.000Z",
          heldForOrder: null,
          createdAt: "2026-12-01T10:00:00.000Z",
          updatedAt: "2026-12-10T09:00:00.000Z",
          version: 4,
        },
        ledger: [],
        canReissueCode: false,
      },
    });

    const out = html(await GiftCardPage({
      params: Promise.resolve({ id: CARD_ID }),
      searchParams: Promise.resolve({}),
    }));
    expect(out).toContain("Disabled");
    expect(out).not.toContain('data-archway-action="cm.gift_card.disable"');
    expect(out).toContain("No ledger entries recorded yet.");
  });

  it("renders a LoadError alert on HTTP 5xx instead of throwing an unhandled error", async () => {
    read.mockResolvedValue({ ok: false, status: 503, error: "Commerce engine is unreachable." });
    const out = html(await GiftCardPage({
      params: Promise.resolve({ id: CARD_ID }),
      searchParams: Promise.resolve({}),
    }));
    expect(out).toContain('role="alert"');
    expect(out).toContain("This gift card could not be loaded");
    expect(out).not.toContain("<h1");
  });
});
