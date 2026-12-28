import { describe, expect, it } from "vitest";
import {
  payoutBreakdown, canViewFinance, gidTail, pickCurrency, safeExternalUrl, sumMoney,
  groupByWeek, inTab, localDay, parseTab, weekLabel, weekStart,
  awaitsEvidence, disputeReasonLabel, disputeStatus, disputeTypeLabel, evidenceDueText, formatFeeEffect, formatMoneyV2, isNegative, parseDay, payoutStatus,
  transactionHref, resolveFinanceRange, transactionTypeLabel, transactionTypeTone, DISPUTE_STATUSES, PAYOUT_STATUSES, TRANSACTION_TYPES,
} from "../../src/lib/finance.ts";

describe("money", () => {
  it("does not present missing payout components as six known zeros", () => {
    const zero = { amount: "0.00", currencyCode: "USD" };
    const net = { ...zero, amount: "123.45" };
    const summary = { chargesGross: zero, refundsGross: zero, adjustmentsGross: zero, chargesFee: zero, refundsFee: zero, adjustmentsFee: zero };
    expect(payoutBreakdown({ summary, net })).toBeNull();
    expect(payoutBreakdown({ summary, net: zero })).toEqual(summary);
    expect(payoutBreakdown({ summary: { ...summary, chargesGross: net }, net })?.chargesGross).toEqual(net);
  });

  it("shows the effect of collected fees and returned fees on net", () => {
    expect(formatFeeEffect({ amount: "3.00", currencyCode: "USD" })).toBe("−$3.00");
    expect(formatFeeEffect({ amount: "-3.00", currencyCode: "USD" })).toBe("$3.00");
    expect(formatFeeEffect({ amount: "0.00", currencyCode: "USD" })).toBe("$0.00");
    expect(formatFeeEffect(undefined)).toBe("—");
  });
  it("formats MoneyV2 in the currency's own scale, negatives included", () => {
    expect(formatMoneyV2({ amount: "12.50", currencyCode: "USD" })).toBe("$12.50");
    expect(formatMoneyV2({ amount: "-4.00", currencyCode: "USD" })).toBe("-$4.00");
    expect(formatMoneyV2({ amount: "500", currencyCode: "JPY" })).toBe("¥500");
    for (const amount of ["", " ", "invalid", "0.001", "1e3"]) expect(formatMoneyV2({ amount, currencyCode: "USD" })).toBe("—");
    expect(formatMoneyV2({ amount: "9007199254740993.01", currencyCode: "USD" })).toBe("$9,007,199,254,740,993.01");
    expect(formatMoneyV2(null)).toBe("—");
    expect(isNegative({ amount: "-0.01", currencyCode: "USD" })).toBe(true);
    expect(isNegative({ amount: "0.00", currencyCode: "USD" })).toBe(false);
  });
});

describe("status labels and tones", () => {
  it("maps every payout status the contract lists, and falls back for an unknown one", () => {
    expect(PAYOUT_STATUSES).toEqual(["SCHEDULED", "IN_TRANSIT", "PAID", "FAILED", "CANCELED"]);
    expect(payoutStatus("IN_TRANSIT")).toEqual({ label: "In transit", tone: "warning" });
    expect(payoutStatus("PAID").tone).toBe("success");
    expect(payoutStatus("FAILED").tone).toBe("danger");
    expect(payoutStatus("ON_HOLD")).toEqual({ label: "On hold", tone: "neutral" });
  });

  it("maps every dispute status, with Needs response as the one that asks for action", () => {
    expect(DISPUTE_STATUSES).toHaveLength(6);
    expect(disputeStatus("NEEDS_RESPONSE")).toEqual({ label: "Needs response", tone: "warning" });
    expect(disputeStatus("WON").tone).toBe("success");
    expect(disputeStatus("LOST").tone).toBe("danger");
    expect(awaitsEvidence("NEEDS_RESPONSE")).toBe(true);
    expect(awaitsEvidence("UNDER_REVIEW")).toBe(false);
  });

  it("labels every transaction type", () => {
    expect(TRANSACTION_TYPES).toHaveLength(10);
    expect(transactionTypeLabel("DISPUTE_WITHDRAWAL")).toBe("Chargeback");
    expect(transactionTypeLabel("DISPUTE_REVERSAL")).toBe("Chargeback reversal");
    expect(transactionTypeLabel("STRIPE_FEE")).toBe("Stripe fee");
    expect(transactionTypeLabel("SOMETHING_NEW")).toBe("Something new");
    expect(transactionTypeTone("CHARGE")).toBe("success");
    expect(transactionTypeTone("DISPUTE_WITHDRAWAL")).toBe("danger");
    expect(transactionTypeTone("REFUND")).toBe("neutral");
  });

  it("words a dispute's type and Stripe reason", () => {
    expect(disputeTypeLabel("INQUIRY")).toBe("Inquiry");
    expect(disputeTypeLabel("CHARGEBACK")).toBe("Chargeback");
    expect(disputeReasonLabel("product_not_received")).toBe("Product not received");
    expect(disputeReasonLabel(null)).toBe("—");
  });
});

describe("evidence due text", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  it("counts whole days ahead, today, and days late", () => {
    expect(evidenceDueText("2026-12-10T12:00:00Z", now)).toBe("Due in 3 days");
    expect(evidenceDueText("2026-12-08T00:00:00Z", now)).toBe("Due in 1 day");
    expect(evidenceDueText("2026-12-07T12:00:00Z", now)).toBe("Due today");
    expect(evidenceDueText("2026-12-05T11:00:00Z", now)).toBe("Overdue by 2 days");
    expect(evidenceDueText("2026-12-07T11:00:00Z", now)).toBe("Overdue by 1 day");
    expect(evidenceDueText(null, now)).toBe("");
    expect(evidenceDueText("not a date", now)).toBe("");
  });
});

describe("summary date range", () => {
  const now = new Date("2026-12-07T09:00:00Z");
  it("parses only real days", () => {
    expect(parseDay("2026-02-28")).toBe("2026-02-28");
    expect(parseDay("2026-02-30")).toBeNull();
    expect(parseDay("12/07/2026")).toBeNull();
    expect(parseDay(undefined)).toBeNull();
  });
  it("defaults to the last 30 days, ending today", () => {
    expect(resolveFinanceRange({}, now)).toEqual({ key: "30d", from: "2026-11-08", to: "2026-12-07", label: "Last 30 days" });
  });
  it("takes a preset, and ignores an unknown one", () => {
    expect(resolveFinanceRange({ range: "7d" }, now)).toMatchObject({ key: "7d", from: "2026-12-01", to: "2026-12-07" });
    expect(resolveFinanceRange({ range: "forever" }, now).key).toBe("30d");
  });
  it("takes a custom range only when both ends are real days in order", () => {
    expect(resolveFinanceRange({ from: "2026-11-01", to: "2026-11-30" }, now)).toEqual({ key: "custom", from: "2026-11-01", to: "2026-11-30", label: "2026-11-01 to 2026-11-30" });
    expect(resolveFinanceRange({ from: "2026-11-30", to: "2026-11-01" }, now).key).toBe("30d");
    expect(resolveFinanceRange({ from: "2026-11-01" }, now).key).toBe("30d");
  });
});

describe("payouts split view helpers", () => {
  it("finds the shop's calendar day, not UTC's", () => {
    expect(localDay("2026-12-07T03:30:00Z", "America/Los_Angeles")).toBe("2026-12-06");
    expect(localDay("2026-12-07T03:30:00Z", "UTC")).toBe("2026-12-07");
    expect(localDay("junk", "UTC")).toBe("");
  });
  it("starts a week on Monday and words it", () => {
    expect(weekStart("2026-12-07")).toBe("2026-12-07");
    expect(weekStart("2026-12-06")).toBe("2026-11-30");
    expect(weekLabel("2026-12-07")).toBe("Dec 7 – 13");
    expect(weekLabel("2026-11-30")).toBe("Nov 30 – Dec 6");
  });
  it("groups newest-first rows by week and keeps their order", () => {
    const rows = [{ d: "2026-12-08T10:00:00Z" }, { d: "2026-12-07T10:00:00Z" }, { d: "2026-12-02T10:00:00Z" }, { d: "2026-11-20T10:00:00Z" }];
    const groups = groupByWeek(rows, (r) => r.d, "UTC");
    expect(groups.map((g) => [g.key, g.items.length])).toEqual([["2026-12-07", 2], ["2026-11-30", 1], ["2026-11-16", 1]]);
  });
  it("picks the tab windows by the shop's calendar", () => {
    const now = new Date("2026-12-09T12:00:00Z");
    expect(parseTab("week")).toBe("week");
    expect(parseTab("nonsense")).toBe("all");
    expect(inTab("all", "2020-01-01T00:00:00Z", now, "UTC")).toBe(true);
    expect(inTab("today", "2026-12-09T01:00:00Z", now, "UTC")).toBe(true);
    expect(inTab("today", "2026-12-08T23:00:00Z", now, "UTC")).toBe(false);
    expect(inTab("week", "2026-12-07T00:00:00Z", now, "UTC")).toBe(true);
    expect(inTab("week", "2026-12-06T23:00:00Z", now, "UTC")).toBe(false);
    expect(inTab("month", "2026-12-01T00:00:00Z", now, "UTC")).toBe(true);
    expect(inTab("month", "2026-11-30T23:00:00Z", now, "UTC")).toBe(false);
  });
});

describe("ids, sums and links", () => {
  it("takes the tail of a gid", () => {
    expect(gidTail("gid://shopify/ShopifyPaymentsPayout/7")).toBe("7");
    expect(gidTail("7")).toBe("7");
  });
  it("adds amounts exactly and picks the shop's currency", () => {
    const usd = (amount: string) => ({ amount, currencyCode: "USD" });
    expect(sumMoney([usd("0.10"), usd("0.20"), usd("-0.05")])).toEqual(usd("0.25"));
    expect(sumMoney([{ amount: "500", currencyCode: "JPY" }, { amount: "20", currencyCode: "JPY" }])).toEqual({ amount: "520", currencyCode: "JPY" });
    expect(sumMoney([usd("1"), { amount: "2", currencyCode: "EUR" }])).toBeNull();
    expect(sumMoney([])).toBeNull();
    expect(pickCurrency([{ amount: "1", currencyCode: "EUR" }, usd("2")], "usd")).toEqual(usd("2"));
    expect(pickCurrency([{ amount: "1", currencyCode: "EUR" }], "USD")?.currencyCode).toBe("EUR");
    expect(pickCurrency([], "USD")).toBeNull();
  });
  it("lets only an https link out", () => {
    expect(safeExternalUrl("https://dashboard.stripe.com/test/disputes/dp_1")).toBe("https://dashboard.stripe.com/test/disputes/dp_1");
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("http://dashboard.stripe.com/x")).toBeNull();
    expect(safeExternalUrl(null)).toBeNull();
    expect(safeExternalUrl("not a url")).toBeNull();
  });
});

describe("who is shown finance", () => {
  it("is an owner, or a key with the finance scope", () => {
    expect(canViewFinance({ role: "owner" })).toBe(true);
    expect(canViewFinance({ role: "staff" })).toBe(false);
    expect(canViewFinance({ role: "staff", scopes: ["customer_pii"] })).toBe(false);
    expect(canViewFinance({ role: "agent", scopes: ["finance"] })).toBe(true);
  });
});

it("changes only the chosen transaction filter and starts at the first page", () => {
  const current = { type: "CHARGE", from: "2026-12-01", cursor: "later", payoutId: "2" };
  expect(transactionHref(current, { payoutId: "none" })).toBe("/finance/transactions?type=CHARGE&from=2026-12-01&payoutId=none");
  expect(transactionHref(current, { from: "", to: "" })).toBe("/finance/transactions?type=CHARGE&payoutId=2");
});
