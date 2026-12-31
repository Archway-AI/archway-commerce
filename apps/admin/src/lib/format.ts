import type { Principal } from "./session.ts";
import { safeTimeZone, longDateTime, relativeDate } from "./relative.ts";
import type { MailingAddress } from "./engine-types.ts";

/** Zero-decimal ISO 4217 currencies: a copy of ISO_ZERO in the engine's src/money/currencies.ts (the admin app imports nothing from src/); keep the two in step. */
export const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF",
]);

export function fractionDigitsForCurrency(currency = "USD"): number {
  return ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase()) ? 0 : 2;
}

/** Formats minor units into an editable numeric string in the currency's major unit (e.g. JPY 500 -> "500", USD 1250 -> "12.50"). */
export function minorToInput(minor: string | number | bigint | null | undefined, currency = "USD"): string {
  if (minor === null || minor === undefined || minor === "") return "";
  const amount = typeof minor === "bigint" ? Number(minor) : Number(minor);
  if (!Number.isFinite(amount)) return "";
  const digits = fractionDigitsForCurrency(currency);
  return (amount / 10 ** digits).toFixed(digits);
}

export const PRICE_REQUIRED = "Enter a price. Use 0 for a free product.";

/** Validate typed amounts before conversion. Never round a merchant's input. */
export function minorUnits(value: string, currency: string) {
  const digits = fractionDigitsForCurrency(currency);
  if (!/^\d+(?:\.\d+)?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > digits) return null;
  const amount = Number(whole + fraction.padEnd(digits, "0"));
  return Number.isSafeInteger(amount) ? amount : null;
}

export function moneyProblem(value: string, currency: string, optional = false): string | null {
  const text = value.trim();
  if (!text) return optional ? null : "Enter an amount.";
  if (minorUnits(text, currency) !== null) return null;
  return fractionDigitsForCurrency(currency) === 0
    ? `Enter a whole ${currency} amount of 0 or more.`
    : `Enter a nonnegative ${currency} amount with up to 2 decimal places.`;
}

/** Convert wire amounts for display. For editable amounts use minorUnits, which rejects excess precision. */
export function inputToMinor(value: string | number, currency = "USD"): number {
  const digits = fractionDigitsForCurrency(currency);
  return Math.round(Number(value) * 10 ** digits);
}

/** An order's address as the lines a merchant reads: name, company, street, "City, PROV ZIP", country, phone. Empty parts are left out. */
export function addressLines(a: MailingAddress | null): string[] {
  if (!a) return [];
  const region = [a.provinceCode ?? a.province, a.zip].filter(Boolean).join(" ");
  const cityLine = [a.city, region].filter(Boolean).join(", ");
  return [a.name, a.company, a.address1, a.address2, cityLine, a.country ?? a.countryCode, a.phone].filter((v): v is string => typeof v === "string" && v.trim() !== "");
}

const INTEGER_FORMATTER = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** Formats integer counts, KPIs, badges, and subtitles with locale grouping (e.g. 12345 -> "12,345"). */
export function formatInt(value: number | bigint | null | undefined): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "bigint") return INTEGER_FORMATTER.format(value);
  if (!Number.isFinite(value)) return "—";
  return INTEGER_FORMATTER.format(Math.round(value));
}

export function formatShippingRate(minor: string | number | null | undefined, currency: string): string {
  if (minor === 0 || minor === "0") return "Free";
  if (typeof minor === "string" && !minor.trim()) return "—";
  return formatMoney(minor, currency);
}

/** Formats minor units as currency text, e.g. ("4999", "USD") -> "$49.99", ("500", "JPY") -> "¥500". */
export function formatMoney(minor: string | number | bigint | null | undefined, currency = "USD"): string {
  if (minor === null || minor === undefined || minor === "") return "—";
  const amount = typeof minor === "bigint" ? Number(minor) : Number(minor);
  if (!Number.isFinite(amount)) return "—";
  const code = currency && currency.length === 3 ? currency.toUpperCase() : "USD";
  const digits = fractionDigitsForCurrency(code);
  const scale = 10 ** digits;
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(amount / scale);
  } catch {
    return `${(amount / scale).toFixed(digits)} ${code}`;
  }
}

/** A chart axis label for minor units: thousands of the major unit abbreviated ("5.0k"), smaller amounts as currency text. */
export function formatMoneyAxis(minor: number, currency = "USD"): string {
  const major = minor / 10 ** fractionDigitsForCurrency(currency);
  if (Math.abs(major) >= 1000) return `${(major / 1000).toFixed(1)}k`;
  return formatMoney(Math.round(minor), currency);
}

export function formatDateTime(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return longDateTime(iso, timeZone);
}

export function formatDateShort(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const tz = safeTimeZone(timeZone);
  return new Intl.DateTimeFormat("en-GB", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: tz,
  }).format(d);
}

export function paginate<T>(items: readonly T[], page: number, pageSize = 20): {
  items: T[];
  page: number;
  totalPages: number;
  total: number;
  hasPrev: boolean;
  hasNext: boolean;
} {
  const safeSize = Math.max(1, pageSize);
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / safeSize));
  const safePage = Math.min(Math.max(1, Math.floor(page || 1)), totalPages);
  const start = (safePage - 1) * safeSize;
  return {
    items: items.slice(start, start + safeSize),
    page: safePage,
    totalPages,
    total,
    hasPrev: safePage > 1,
    hasNext: safePage < totalPages,
  };
}

export type FourEyesCheck =
  | { allowed: true }
  | { allowed: false; reason: string };

/**
 * Four-eyes rule for governed approvals:
 * - Only pending requests can be decided.
 * - Only a human (owner or staff) may approve or reject; agents never decide.
 * - The requester cannot approve or reject their own request.
 */
export function canDecideApproval(
  principal: Pick<Principal, "id" | "kind" | "role">,
  approval: { status: string; requester: { id: string; onBehalfOf?: string | undefined } },
): FourEyesCheck {
  if (approval.status !== "pending") {
    return { allowed: false, reason: `This request is already ${approval.status}.` };
  }
  if (principal.kind !== "person" || principal.role === "agent") {
    return { allowed: false, reason: "Only an owner or staff member can approve or reject requests." };
  }
  if (principal.id === approval.requester.id) {
    return {
      allowed: false,
      reason: "Four-eyes rule: you requested this action, so a different staff member or owner must decide it.",
    };
  }
  return { allowed: true };
}

/**
 * Who can finish an approved or outcome_unknown request via POST /approvals/:id/execute:
 * - Only approved or outcome_unknown requests that Commerce executes (not Base).
 * - Any human (owner or staff), including a second person when the requester is away.
 * - Never the shared admin token or an agent key.
 */
export function canExecuteApproval(
  principal: Pick<Principal, "id" | "kind" | "role" | "sharedToken">,
  approval: { status: string; executor?: string | undefined },
): FourEyesCheck {
  if (approval.status !== "approved" && approval.status !== "outcome_unknown") {
    return { allowed: false, reason: `This request is ${approval.status} and cannot be run.` };
  }
  if (approval.executor === "base") {
    return { allowed: false, reason: "This action is executed by Base." };
  }
  if (principal.sharedToken) {
    return { allowed: false, reason: "Sign in with your own staff or owner key to finish requests." };
  }
  if (principal.kind !== "person" || principal.role === "agent") {
    return { allowed: false, reason: "Only an owner or staff member can finish requests." };
  }
  return { allowed: true };
}

export type OrderSubscriptionContext = {
  id: string;
  attributes?: { key: string; value: string }[] | null | undefined;
};

export type SubscriptionContractSummary = {
  id: string;
  originOrderId?: string | null | undefined;
  status: string;
};

/**
 * Returns the subscription contract(s) created or renewed by an order.
 * Checks both subscription contracts whose originOrderId matches the order id,
 * and order attributes marking a subscription renewal or contract id.
 */
export function linkedSubscriptionsForOrder(
  order: OrderSubscriptionContext,
  contracts: readonly SubscriptionContractSummary[],
): { hasSubscription: boolean; contractIds: string[] } {
  const ids = new Set<string>();
  for (const c of contracts) {
    if (c.originOrderId && c.originOrderId.toLowerCase() === order.id.toLowerCase()) {
      ids.add(c.id);
    }
  }
  for (const attr of order.attributes ?? []) {
    const k = attr.key.toLowerCase();
    if (
      (k === "subscription_contract_id" || k === "subscription_renewal_contract_id" || k === "subscription_id") &&
      attr.value.trim()
    ) {
      ids.add(attr.value.trim());
    }
  }
  return { hasSubscription: ids.size > 0, contractIds: [...ids] };
}

export function isTodayUtc(iso: string, now = new Date()): boolean {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return false;
  return (
    d.getUTCFullYear() === now.getUTCFullYear() &&
    d.getUTCMonth() === now.getUTCMonth() &&
    d.getUTCDate() === now.getUTCDate()
  );
}

export function formatRelativeDate(iso: string | null | undefined, now = new Date()): string {
  return relativeDate(iso, now) || iso || "—";
}

/** The records either side of `current` in a list, for a detail page's previous/next arrows. */
export function neighbours<T>(items: readonly T[], isCurrent: (item: T) => boolean): { prev: T | null; next: T | null } {
  const i = items.findIndex(isCurrent);
  if (i < 0) return { prev: null, next: null };
  return { prev: items[i - 1] ?? null, next: items[i + 1] ?? null };
}

/** Who can decide a pending approval, in the words the banner shows. Mirrors canDecideApproval, without a request to check. */
export const APPROVER_HINT =
  "Who can approve: an owner or staff member other than the person who made the request. Agents cannot approve.";
