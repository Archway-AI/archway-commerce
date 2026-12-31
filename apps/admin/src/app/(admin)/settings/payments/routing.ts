import { fractionDigitsForCurrency } from "../../../../lib/format.ts";

type Route = { paymentProvider: string; providerAccountId: string; merchantAccountId: string };
type Target = Route & { name: string; live: boolean };

export const conditions = {
  currency: "Currency",
  shippingCountry: "Shipping country",
  billingCountry: "Billing country",
  minTotalMinor: "Minimum total",
  maxTotalMinor: "Maximum total",
  channel: "Channel",
  paymentMethodFamily: "Payment method",
  riskTag: "Risk tag",
  productTag: "Product tag",
};

export const checkoutConditions = ["currency", "shippingCountry", "minTotalMinor", "maxTotalMinor", "productTag"] as const;

export type RoutingRule = Route & Partial<Record<keyof typeof conditions, string | null>> & {
  id: string;
  name: string;
  priority: number;
  onInactiveTarget: "skip_to_next" | "refuse";
  fallbacks: Route[];
  retiredAt: string | null;
};

export type RoutingSettings = { rules: RoutingRule[]; targets: Target[] };
export type AcceptancePage = {
  rows: {
    day: string;
    paymentProvider: string;
    merchantAccountId: string | null;
    currency: string;
    succeededSales: number;
    totalAttempts: number;
    effectiveFeeBps: number | null;
    acceptanceRateBps: number | null;
  }[];
  nextOffset: number | null;
};

export const pageSize = 20;

export function providerLabel(value: string) {
  if (value === "paypal") return "PayPal";
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Preserve the engine's full 19-digit range without passing through a floating-point amount. */
export function routingRequest(form: FormData, targets: Target[], storeCurrency = "USD") {
  const value = (field: string) => String(form.get(field) ?? "").trim();
  const ids = ["primary", "first", "second"].map(value);
  if (!ids[0]) return { error: "Choose a primary merchant account." };
  if (ids[2] && !ids[1]) return { error: "Choose the first fallback before the second." };
  const primary = targets.find((target) => target.merchantAccountId === ids[0]);
  const routes: Route[] = [];
  for (const id of ids.filter(Boolean)) {
    const target = targets.find((t) => t.merchantAccountId === id);
    if (!target) return { error: "Reload to see available merchant accounts." };
    if (target.live !== primary?.live) return { error: "Choose accounts in the same mode (live or test)." };
    if (routes.some((r) => r.merchantAccountId === id)) return { error: "Choose a different account for each route." };
    routes.push({ paymentProvider: target.paymentProvider, providerAccountId: target.providerAccountId, merchantAccountId: id });
  }
  const currency = value("currency").toUpperCase() || storeCurrency;
  const digits = fractionDigitsForCurrency(currency);
  for (const field of ["minTotal", "maxTotal"]) {
    const text = value(field);
    if (!text) continue;
    const [whole = "", fraction = ""] = text.split(".");
    if (!/^\d+(?:\.\d+)?$/.test(text) || fraction.length > digits) {
      return { error: digits ? `Enter a nonnegative ${currency} amount with up to ${digits} decimal places.` : `Enter a whole ${currency} amount of 0 or more.` };
    }
    const minor = BigInt(whole + fraction.padEnd(digits, "0"));
    if (minor > 9223372036854775807n) return { error: "Amount too large." };
    form.set(field + "Minor", String(minor));
  }
  const min = value("minTotalMinor");
  const max = value("maxTotalMinor");
  if (min && max && BigInt(min) > BigInt(max)) return { error: "Minimum total must be at or below maximum total." };
  const predicates = Object.fromEntries(checkoutConditions.filter(value).map((key) => [
    key, key === "currency" || key.endsWith("Country") ? value(key).toUpperCase() : value(key),
  ]));
  return {
    body: {
      name: value("name"), channel: "checkout", priority: Number(value("priority")), onInactiveTarget: value("onInactiveTarget"),
      ...predicates, ...routes[0], fallbacks: routes.slice(1),
    },
  };
}
