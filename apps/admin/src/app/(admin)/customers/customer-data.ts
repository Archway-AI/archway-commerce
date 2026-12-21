import type { CustomerSummary, OrderSummary } from "../../../lib/engine-types.ts";

/** What GET /customers/:id returns today (the engine's field names), beside the modelled ones in engine-types. */
export type EngineAddress = {
  id?: string;
  firstName?: string | null;
  lastName?: string | null;
  company?: string | null;
  address1?: string | null;
  address2?: string | null;
  city?: string | null;
  provinceCode?: string | null;
  countryCode?: string | null;
  zip?: string | null;
  phone?: string | null;
  isDefault?: boolean;
};
export type PrivacyRequestRecord = {
  id: string;
  kind: string;
  requestedBy: string;
  reason: string | null;
  requestedAt: string;
  completedAt: string | null;
};

export type EngineCustomer = CustomerSummary & {
  createdAt?: string;
  phone?: string | null;
  note?: string | null;
  redacted?: boolean;
  defaultAddress?: EngineAddress | null;
  addresses?: EngineAddress[];
  privacyRequests?: PrivacyRequestRecord[];
};

const regions = typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames(["en"], { type: "region" }) : null;

export function countryName(code: string | null | undefined): string {
  if (!code) return "";
  try {
    return regions?.of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}

/** The Location column combines city and country, as in "Ottawa, Canada". */
export function locationOf(a: EngineAddress | null | undefined, fallback?: CustomerSummary): string {
  const city = a?.city ?? fallback?.city;
  const country = a ? countryName(a.countryCode) : fallback?.country ?? "";
  return [city, country].filter(Boolean).join(", ");
}

export const fullName = (c: { firstName?: string | null | undefined; lastName?: string | null | undefined; email?: string | undefined }): string =>
  [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email || "Customer";

export type CustomerTotals = { count: number; spentMinor: bigint };

/** Orders and amount spent per email, from the orders that were read. */
export function totalsByEmail(orders: readonly OrderSummary[]): Map<string, CustomerTotals> {
  const out = new Map<string, CustomerTotals>();
  for (const o of orders) {
    if (!o.email || o.status === "cancelled") continue;
    const key = o.email.toLowerCase();
    const cur = out.get(key) ?? { count: 0, spentMinor: 0n };
    out.set(key, { count: cur.count + 1, spentMinor: cur.spentMinor + BigInt(o.totals.totalMinor) });
  }
  return out;
}
