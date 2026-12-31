import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Acceptance } from "../../src/app/(admin)/settings/payments/acceptance.tsx";
import { RoutingRules } from "../../src/app/(admin)/settings/payments/routing-rules.tsx";
import { routingRequest } from "../../src/app/(admin)/settings/payments/routing.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const primary = { paymentProvider: "stripe", providerAccountId: "a", merchantAccountId: "m1" };
const first = { paymentProvider: "braintree", providerAccountId: "b", merchantAccountId: "m2" };
const second = { paymentProvider: "adyen", providerAccountId: "c", merchantAccountId: "m3" };
const targets = [primary, first, second].map((route) => ({ ...route, name: "Main", live: false }));

function create(values: Record<string, string>) {
  const form = new FormData();
  form.set("name", " Domestic ");
  form.set("priority", "10");
  form.set("primary", "m1");
  form.set("onInactiveTarget", "skip_to_next");
  for (const [key, value] of Object.entries(values)) form.set(key, value);
  return routingRequest(form, targets);
}

it("creates a wildcard or scoped rule with exact totals and ordered cross-provider targets", () => {
  const wildcard = { channel: "checkout", name: "Domestic", priority: 10, ...primary, onInactiveTarget: "skip_to_next", fallbacks: [] };
  expect(create({ currency: "", second: "" })).toEqual({ body: wildcard });
  const minTotalMinor = "9007199254740993";
  expect(create({ first: "m2", second: "m3", minTotalMinor, currency: "usd", shippingCountry: "us", onInactiveTarget: "refuse" }))
    .toEqual({ body: { ...wildcard, minTotalMinor, currency: "USD", shippingCountry: "US", onInactiveTarget: "refuse", fallbacks: [first, second] } });
});

it("blocks repeated accounts, unknown targets, gaps and inverted ranges", () => {
  expect(create({ first: "m1" }).error).toMatch(/different/);
  expect(create({ first: "m2", second: "m2" }).error).toMatch(/different/);
  expect(create({ first: "missing" }).error).toMatch(/Reload/);
  expect(create({ second: "m3" }).error).toMatch(/first fallback/);
  expect(create({ minTotalMinor: "9007199254740993", maxTotalMinor: "9007199254740992" }).error).toMatch(/Minimum/);
});

it("converts displayed routing totals without rounding or adding a currency condition", () => {
  expect(create({ minTotal: "90071992547409.93", currency: "USD" }).body).toMatchObject({ minTotalMinor: "9007199254740993" });
  expect(create({ minTotal: "25", currency: "JPY" }).body).toMatchObject({ minTotalMinor: "25" });
  expect(create({ minTotal: "0.01", currency: "JPY" }).error).toMatch(/whole/);
  expect(create({ minTotal: "10.01", maxTotal: "10.00", currency: "GBP" }).error).toMatch(/Minimum/);
  expect(create({ minTotal: "9.99" }).body).toMatchObject({ minTotalMinor: "999" });
  expect(create({ minTotal: "9.99" }).body).not.toHaveProperty("currency");
});

it("refuses a fallback in another payment mode", () => {
  const form = new FormData();
  form.set("primary", "m1");
  form.set("first", "m2");
  expect(routingRequest(form, targets.map((t) => ({ ...t, live: t.merchantAccountId === "m2" }))).error).toMatch(/same mode/);
});

it("shows rule conditions and fallback order and offers retirement only for active rules", () => {
  const active = { ...primary, id: "r1", priority: 1, name: "Domestic", retiredAt: null, shippingCountry: "US", onInactiveTarget: "refuse" as const, fallbacks: [first, second] };
  const retired = { ...active, id: "r2", name: "Old domestic", retiredAt: "2026-01-01" };
  const output = html(createElement(RoutingRules, { rules: [active, retired], targets }));
  expect(output).toContain("Create rule");
  expect(output).toContain("Shipping country US · Refuse if inactive");
  expect(output).toContain("Fallback 1 · braintree · m2");
  expect(output).toContain("Fallback 2 · adyen · m3");
  expect(output).toContain("Retired");
  expect(output.match(/>Retire</g)).toHaveLength(1);
});

it("renders daily MID rates, distinguishes unavailable fees from zero and links adjacent pages", () => {
  const row = { day: "2026-12-10", ...primary, currency: "USD", succeededSales: 10, totalAttempts: 12, effectiveFeeBps: 0, acceptanceRateBps: 8333 };
  const output = html(createElement(Acceptance, {
    rows: [row, { ...row, ...first, effectiveFeeBps: null, acceptanceRateBps: null, succeededSales: 0, totalAttempts: 0 }],
    nextOffset: 40, offset: 20,
  }));
  expect(output).toContain("m1");
  expect(output).toContain("83.33%");
  expect(output).toContain("<dt>Payments</dt><dd>10 of 12</dd>");
  expect(output).toContain("<dt>Payments</dt><dd>0 of 0</dd>");
  expect(output).toContain("0.00%");
  expect(output.match(/>—</g)).toHaveLength(2);
  expect(output).toContain("offset=40#acceptance");
  expect(output).toContain("offset=0#acceptance");
});
