import { describe, expect, it } from "vitest";
import { formatMoney } from "../../src/lib/format.ts";
import {
  absoluteMoney,
  addEntries,
  collapseAdjacentEvents,
  commentEntryFromPost,
  customerLabel,
  customerName,
  dayKey,
  dayLabel,
  defaultOwner,
  describeMoved,
  expiryLabel,
  expiryToIso,
  failureMessage,
  formatAddress,
  formatClockTime,
  formatDecimalMoney,
  formatMinorMoney,
  groupByDay,
  mergeOverrideFields,
  mergePreviewQuery,
  parseMoneyInput,
  presentSummary,
  remainingLabel,
  splitByField,
  splitMergeErrors,
  userErrorsOf,
  valuesDiffer,
} from "../../src/lib/customer-depth-helpers.ts";

const NY = "America/New_York";

describe("money display", () => {
  it("formats decimal strings, keeps the sign and handles zero-decimal currencies", () => {
    expect(formatDecimalMoney("12.5", "USD")).toBe("$12.50");
    expect(formatDecimalMoney("77.0", "CAD")).toBe("CA$77.00");
    expect(formatDecimalMoney("-5.00", "USD")).toBe("-$5.00");
    expect(formatDecimalMoney("1200", "JPY")).toBe("¥1,200");
    expect(formatDecimalMoney("", "USD")).toBe("—");
    expect(formatDecimalMoney("abc", "USD")).toBe("—");
  });

  it("formats 3-decimal currencies such as KWD and BHD with 3 decimals", () => {
    expect(formatDecimalMoney("12.345", "KWD")).toBe("KWD\u00a012.345");
    expect(formatDecimalMoney("12.5", "KWD")).toBe("KWD\u00a012.500");
    expect(formatDecimalMoney("1.234", "BHD")).toBe("BHD\u00a01.234");
    expect(formatDecimalMoney("12.345", "IQD")).toBe("IQD\u00a012.345");
    expect(formatMinorMoney("12345", "KWD")).toBe("KWD\u00a012.345");
    expect(
      remainingLabel({ amount: { amount: "12.500" }, remaining: { amount: "5.125" }, expired: false }, "KWD"),
    ).toBe("KWD\u00a05.125 left of KWD\u00a012.500");
  });

  it("preserves engine decimal precision for currencies like IDR and matches formatMoney", () => {
    expect(formatDecimalMoney("123.45", "IDR")).toBe("IDR\u00a0123.45");
    expect(formatDecimalMoney("123.45", "IDR")).toBe(formatMoney("12345", "IDR"));
    expect(formatDecimalMoney("123.0", "IDR")).toBe("IDR\u00a0123.00");
    expect(formatDecimalMoney("123.0", "IDR")).toBe(formatMoney("12300", "IDR"));
    expect(formatDecimalMoney("-123.45", "IDR")).toBe("-IDR\u00a0123.45");
    expect(absoluteMoney("-123.45", "IDR")).toBe("IDR\u00a0123.45");
    expect(formatMinorMoney("12345", "IDR")).toBe("IDR\u00a0123.45");
    expect(
      remainingLabel({ amount: { amount: "123.45" }, remaining: { amount: "23.45" }, expired: false }, "IDR"),
    ).toBe("IDR\u00a023.45 left of IDR\u00a0123.45");
    expect(formatDecimalMoney("123.45", "HUF")).toBe("HUF\u00a0123.45");
    expect(formatDecimalMoney("1200.0", "JPY")).toBe("¥1,200");
    expect(formatDecimalMoney("1200.0", "JPY")).toBe(formatMoney("1200", "JPY"));
    expect(formatDecimalMoney("1.2345", "CLF")).toBe("CLF\u00a01.2345");
  });

  it("shows a debit entry without its sign", () => {
    expect(absoluteMoney("-5.00", "USD")).toBe("$5.00");
    expect(absoluteMoney("12.50", "USD")).toBe("$12.50");
  });

  it("converts minor units using the currency's decimals", () => {
    expect(formatMinorMoney("4999", "USD")).toBe("$49.99");
    expect(formatMinorMoney("4999", "JPY")).toBe("¥4,999");
  });
});

describe("parseMoneyInput", () => {
  it.each(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"])("enforces the two-place storage limit for %s", (currency) => {
    expect(parseMoneyInput("12.345", currency)).toEqual({ ok: false, message: "Use at most 2 decimal places." });
    expect(parseMoneyInput("12.340", currency)).toEqual({ ok: true, amount: "12.340" });
  });

  it("normalizes to the engine's decimal string", () => {
    expect(parseMoneyInput("12.5", "USD")).toEqual({ ok: true, amount: "12.50" });
    expect(parseMoneyInput(" $1,200 ", "USD")).toEqual({ ok: true, amount: "1200.00" });
    expect(parseMoneyInput("3000", "JPY")).toEqual({ ok: true, amount: "3000" });
    expect(parseMoneyInput("123.45", "IDR")).toEqual({ ok: true, amount: "123.45" });
  });

  it("refuses empty, zero, negative, extra decimals and text", () => {
    expect(parseMoneyInput("", "USD").ok).toBe(false);
    expect(parseMoneyInput("0", "USD")).toEqual({ ok: false, message: "Enter an amount greater than 0." });
    expect(parseMoneyInput("-4", "USD").ok).toBe(false);
    expect(parseMoneyInput("1.234", "USD")).toEqual({ ok: false, message: "Use at most 2 decimal places." });
    expect(parseMoneyInput("1.5", "JPY")).toEqual({ ok: false, message: "Enter a whole amount." });
    expect(parseMoneyInput("ten", "USD").ok).toBe(false);
  });

  it("can take the full IDR balance and accepts representable legacy amounts", () => {
    expect(parseMoneyInput("76.55", "IDR")).toEqual({ ok: true, amount: "76.55" });
    expect(parseMoneyInput("12.3400", "CLF")).toEqual({ ok: true, amount: "12.34" });
    expect(parseMoneyInput("12.345", "KWD").ok).toBe(false);
  });
});

describe("expiryToIso", () => {
  const now = new Date(2026, 11, 7, 12, 0, 0);

  it("is the end of that day in the local time zone", () => {
    const iso = expiryToIso("2027-01-03", now);
    expect(iso).not.toBeNull();
    const d = new Date(iso as string);
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()]).toEqual([2027, 0, 3, 23, 59]);
  });

  it("refuses a day that has passed, a bad date and an empty value", () => {
    expect(expiryToIso("2026-12-06", now)).toBeNull();
    expect(expiryToIso("2026-02-31", now)).toBeNull();
    expect(expiryToIso("", now)).toBeNull();
  });

  it("allows the rest of today", () => {
    expect(expiryToIso("2026-12-07", now)).not.toBeNull();
  });
});

describe("day grouping", () => {
  // 03:00 UTC on Dec 7 is 10:00 pm on Dec 6 in New York.
  const now = new Date("2026-12-07T17:00:00Z");

  it("uses the time zone's calendar day, not UTC", () => {
    expect(dayKey("2026-12-07T03:00:00Z", NY)).toBe("2026-12-06");
    expect(dayKey("2026-12-07T03:00:00Z", "UTC")).toBe("2026-12-07");
    expect(dayKey("not a date", NY)).toBe("");
  });

  it("labels Today, Yesterday, this year and other years", () => {
    expect(dayLabel("2026-12-07", "2026-12-07")).toBe("Today");
    expect(dayLabel("2026-12-06", "2026-12-07")).toBe("Yesterday");
    expect(dayLabel("2026-12-03", "2026-12-07")).toBe("Dec 3");
    expect(dayLabel("2025-12-03", "2026-12-07")).toBe("Dec 3, 2025");
    expect(dayLabel("2026-11-30", "2026-12-01")).toBe("Yesterday");
    expect(dayLabel("", "2026-12-07")).toBe("Earlier");
  });

  it("groups newest-first entries across a UTC midnight", () => {
    const entries = [
      { id: "a", at: "2026-12-07T15:00:00Z" },
      { id: "b", at: "2026-12-07T03:00:00Z" },
      { id: "c", at: "2026-12-06T20:00:00Z" },
      { id: "d", at: "2026-12-03T12:00:00Z" },
    ];
    const groups = groupByDay(entries, now, NY);
    expect(groups.map((g) => [g.label, g.items.map((i) => i.id)])).toEqual([
      ["Today", ["a"]],
      ["Yesterday", ["b", "c"]],
      ["Dec 3", ["d"]],
    ]);
  });

  it("keeps an entry with a bad date in its own Earlier group", () => {
    const groups = groupByDay([{ id: "x", at: "nope" }], now, NY);
    expect(groups).toEqual([{ key: "", label: "Earlier", items: [{ id: "x", at: "nope" }] }]);
  });

  it("formats the clock time lower case in the time zone", () => {
    expect(formatClockTime("2026-12-06T19:24:00Z", NY)).toBe("2:24 pm");
    expect(formatClockTime("2026-12-06T07:05:00Z", "UTC")).toBe("7:05 am");
    expect(formatClockTime("bad", "UTC")).toBe("");
  });
});

describe("timeline sentences", () => {
  it("turns minor units and engine decimal amounts in order sentences into formatted money", () => {
    expect(presentSummary({ kind: "order", summary: "Placed order #1001 (4999 USD)" })).toBe("Placed order #1001 for $49.99");
    expect(presentSummary({ kind: "order", summary: "Placed order #1003 (77.0 CAD)" })).toBe("Placed order #1003 for CA$77.00");
    expect(presentSummary({ kind: "order", summary: "Placed order #1001 (49.99 USD)" })).toBe("Placed order #1001 for $49.99");
    expect(presentSummary({ kind: "order", summary: "Placed order #1004 (123.45 IDR)" })).toBe("Placed order #1004 for IDR\u00a0123.45");
  });

  it("collapses adjacent identical event entries while preserving non-adjacent and non-event entries", () => {
    const entries = [
      { id: "event:3", kind: "event" as const, at: "2026-12-07T09:34:10Z", summary: "Customer details updated" },
      { id: "event:2", kind: "event" as const, at: "2026-12-07T09:34:05Z", summary: "Customer details updated" },
      { id: "order:1", kind: "order" as const, at: "2026-12-07T09:30:00Z", summary: "Placed order #1003 (77.0 CAD)", orderId: "o1" },
      { id: "event:1", kind: "event" as const, at: "2026-12-07T09:20:00Z", summary: "Customer details updated" },
      { id: "comment:2", kind: "comment" as const, at: "2026-12-07T09:10:00Z", summary: "Called back" },
      { id: "comment:1", kind: "comment" as const, at: "2026-12-07T09:05:00Z", summary: "Called back" },
    ];
    const collapsed = collapseAdjacentEvents(entries);
    expect(collapsed.map((e) => ({ id: e.id, count: e.count }))).toEqual([
      { id: "event:3", count: 2 },
      { id: "order:1", count: undefined },
      { id: "event:1", count: undefined },
      { id: "comment:2", count: undefined },
      { id: "comment:1", count: undefined },
    ]);
  });

  it("does not collapse adjacent event entries with different raw engine topics that render the same sentence", () => {
    const entries = [
      { id: "event:4", kind: "event" as const, at: "2026-12-07T09:35:00Z", summary: "customer_addresses/default" },
      { id: "event:3", kind: "event" as const, at: "2026-12-07T09:34:50Z", summary: "customer_tags/updated" },
      { id: "event:2", kind: "event" as const, at: "2026-12-07T09:34:40Z", summary: "customer_tags/updated" },
    ];
    const collapsed = collapseAdjacentEvents(entries);
    expect(collapsed.map((e) => ({ id: e.id, summary: e.summary, count: e.count }))).toEqual([
      { id: "event:4", summary: "customer_addresses/default", count: undefined },
      { id: "event:3", summary: "customer_tags/updated", count: 2 },
    ]);
  });

  it("replaces the consent source code with words", () => {
    expect(presentSummary({ kind: "consent", summary: "Email marketing: subscribed (admin)" })).toBe("Email marketing: subscribed by staff");
    expect(presentSummary({ kind: "consent", summary: "SMS marketing: unsubscribed (storefront_form)" })).toBe(
      "SMS marketing: unsubscribed from the storefront form",
    );
  });

  it("formats store credit amounts", () => {
    expect(presentSummary({ kind: "credit", summary: "Store credit added: 12.50 USD" })).toBe("Store credit added: $12.50");
    expect(presentSummary({ kind: "credit", summary: "Store credit taken: 123.45 IDR" })).toBe("Store credit taken: IDR\u00a0123.45");
  });

  it("hides a raw topic name but never rewrites a comment", () => {
    expect(presentSummary({ kind: "event", summary: "customer_addresses/default" })).toBe("Customer record updated");
    expect(presentSummary({ kind: "comment", summary: "refund/approved" })).toBe("refund/approved");
    expect(presentSummary({ kind: "event", summary: "Address added" })).toBe("Address added");
  });

  it("gives a posted comment the feed's id shape and does not repeat entries", () => {
    const posted = commentEntryFromPost({ id: "abc", at: "2026-12-07T10:00:00Z", summary: "Called back", author: "Olive" });
    expect(posted.id).toBe("comment:abc");
    expect(commentEntryFromPost({ ...posted, id: "comment:abc" }).id).toBe("comment:abc");
    const fromFeed = [{ id: "comment:abc", kind: "comment" as const, at: posted.at, summary: "Called back" }];
    expect(addEntries(fromFeed, [posted], "start")).toHaveLength(1);
    const older = { id: "order:1", kind: "order" as const, at: "2026-12-01T00:00:00Z", summary: "x" };
    expect(addEntries(fromFeed, [older, older], "end").map((e) => e.id)).toEqual(["comment:abc", "order:1"]);
  });
});

describe("engine refusals", () => {
  const data = {
    error: "Refused",
    userErrors: [
      { field: ["debitAmount", "amount"], message: "Only 3.00 USD left", code: "INSUFFICIENT_FUNDS" },
      { field: ["customerOneId"], message: "Other problem" },
      { nope: true },
    ],
  };

  it("reads userErrors and ignores malformed rows", () => {
    expect(userErrorsOf(data)).toEqual([
      { field: ["debitAmount", "amount"], message: "Only 3.00 USD left", code: "INSUFFICIENT_FUNDS" },
      { field: ["customerOneId"], message: "Other problem" },
    ]);
    expect(userErrorsOf(null)).toEqual([]);
    expect(userErrorsOf({ userErrors: "x" })).toEqual([]);
  });

  it("puts a refusal next to its input", () => {
    expect(splitByField(userErrorsOf(data), ["amount", "expiresAt"])).toEqual({
      byField: { amount: "Only 3.00 USD left" },
      other: ["Other problem"],
    });
  });

  it("prefers the field message, then the error text, then the fallback", () => {
    expect(failureMessage(data, "Refused", "Failed")).toBe("Only 3.00 USD left");
    expect(failureMessage({}, "Refused", "Failed")).toBe("Refused");
    expect(failureMessage(null, null, "Failed")).toBe("Failed");
  });
});

describe("store credit labels", () => {
  const now = new Date("2026-12-07T17:00:00Z");

  it("describes expiry", () => {
    expect(expiryLabel({ expiresAt: "2027-01-03T12:00:00Z", expired: false }, now, "UTC")).toBe("Expires Jan 3, 2027");
    expect(expiryLabel({ expiresAt: "2026-12-20T12:00:00Z", expired: false }, now, "UTC")).toBe("Expires Dec 20");
    expect(expiryLabel({ expiresAt: "2026-12-07T23:00:00Z", expired: false }, now, "UTC")).toBe("Expires today");
    expect(expiryLabel({ expiresAt: "2026-12-01T00:00:00Z", expired: true }, now, "UTC")).toBe("Expired");
    expect(expiryLabel({ expiresAt: null, expired: false }, now, "UTC")).toBe("No expiry");
  });

  it("describes what is left of a credit", () => {
    const lot = (left: string, expired = false) => ({ amount: { amount: "12.50" }, remaining: { amount: left }, expired });
    expect(remainingLabel(lot("5.00"), "USD")).toBe("$5.00 left of $12.50");
    expect(remainingLabel(lot("0.00"), "USD")).toBe("Used up");
    expect(remainingLabel(lot("0.00", true), "USD")).toBe("$12.50 credit");
  });
});

describe("merge choices", () => {
  const A = "11111111-1111-7111-8111-111111111111";
  const B = "22222222-2222-7222-8222-222222222222";

  it("sends no overrides when nothing was chosen", () => {
    expect(mergePreviewQuery(A, B, {})).toBe(`customerOneId=${A}&customerTwoId=${B}`);
    expect(mergeOverrideFields({})).toBeUndefined();
  });

  it("maps each choice to the engine's parameter name", () => {
    const params = new URLSearchParams(
      mergePreviewQuery(A, B, { email: B, firstName: A, lastName: B, phone: A, defaultAddress: B, tags: ["vip", "wholesale"] }),
    );
    expect(Object.fromEntries(params)).toEqual({
      customerOneId: A,
      customerTwoId: B,
      customerIdOfEmailToKeep: B,
      customerIdOfFirstNameToKeep: A,
      customerIdOfLastNameToKeep: B,
      customerIdOfPhoneNumberToKeep: A,
      customerIdOfDefaultAddressToKeep: B,
      tags: "vip,wholesale",
    });
  });

  it("keeps an empty note, which means clear the note", () => {
    expect(new URLSearchParams(mergePreviewQuery(A, B, { note: "" })).get("note")).toBe("");
    expect(mergeOverrideFields({ note: "" })).toEqual({ note: "" });
  });

  it("keeps note text with special characters intact in the query", () => {
    const q = mergePreviewQuery(A, B, { note: "a&b=c, d" });
    expect(new URLSearchParams(q).get("note")).toBe("a&b=c, d");
  });

  it("builds the POST body with tags as a list", () => {
    expect(mergeOverrideFields({ email: A, tags: ["a", "b"], note: "keep" })).toEqual({
      customerIdOfEmailToKeep: A,
      note: "keep",
      tags: ["a", "b"],
    });
  });

  it("finds which customer a default value came from", () => {
    const a = { id: A, value: "Jane" };
    const b = { id: B, value: "Janet" };
    expect(defaultOwner("Janet", a, b)).toBe(B);
    expect(defaultOwner(" Jane ", a, b)).toBe(A);
    expect(defaultOwner("Other", a, b)).toBeNull();
    expect(defaultOwner(null, { id: A, value: "" }, b)).toBe(A);
  });

  it("asks only where the two values differ", () => {
    expect(valuesDiffer("Jane", " Jane ")).toBe(false);
    expect(valuesDiffer("Jane", null)).toBe(true);
    expect(valuesDiffer(null, "")).toBe(false);
  });

  it("separates blockers from choices a person can make", () => {
    const errors = [
      { errorFields: ["SUBSCRIPTIONS"], message: "Both customers have subscription contracts" },
      { errorFields: ["OVERRIDE_FIELDS"], message: "Both customers have a different note" },
    ];
    expect(splitMergeErrors(errors)).toEqual({ blockers: [errors[0]], needsChoice: [errors[1]] });
  });

  it("describes what moved and skips zero counts", () => {
    expect(describeMoved({ orders: 3, draftOrders: 0, addresses: 1, storeCredit: 2, comments: 0 })).toEqual([
      "3 orders",
      "1 address",
      "2 store credit entries",
    ]);
    expect(describeMoved(null)).toEqual([]);
  });
});

describe("customer names", () => {
  it("never falls back to an id", () => {
    expect(customerName({ firstName: "Jane", lastName: "Doe", email: "j@x.com" })).toBe("Jane Doe");
    expect(customerName({ firstName: null, lastName: null, email: "j@x.com" })).toBe("j@x.com");
    expect(customerName({})).toBe("Unnamed customer");
    expect(customerLabel({ firstName: "Jane", lastName: "Doe", email: "j@x.com" })).toBe("Jane Doe (j@x.com)");
    expect(customerLabel({ email: "j@x.com" })).toBe("j@x.com");
  });

  it("formats an address on one line", () => {
    expect(
      formatAddress({ address1: "1 Main St", address2: "Apt 4", city: "Portland", provinceCode: "OR", zip: "97201", countryCode: "US" }),
    ).toBe("1 Main St Apt 4, Portland, OR 97201, US");
    expect(formatAddress(null)).toBe("");
  });
});
