import type { Principal } from "./session.ts";
import { safeTimeZone } from "./relative.ts";
import type { ApprovalItem, MailingAddress } from "./engine-types.ts";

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

/** Parses an editable numeric string in the currency's major unit into minor units (e.g. JPY "500" -> 500, USD "12.50" -> 1250). */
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

// Mirror ISO_TWO from src/money/currencies.ts. An unknown refund currency has no safe display scale.
const REFUND_TWO_DECIMAL_CURRENCIES = new Set(`
  AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BMD BND BOB BOV BRL BSD BTN BWP BYN BZD CAD CDF CHE CHF CHW CNY COP COU CRC CUP
  CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GTQ GYD HKD HNL HTG HUF IDR ILS INR IRR JMD KES KGS KHR KPW KYD
  KZT LAK LBP LKR LRD LSL MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MXV MYR MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR
  PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD USN UYU
  UZS VED VES WST XAD XCD XCG YER ZAR ZMW ZWG`.trim().split(/\s+/));

/** Only currencies with a known Commerce display scale. No fallback to the shop currency. */
export function supportedCurrencyCode(value: unknown): string | null {
  if (typeof value !== "string" || !/^[a-z]{3}$/i.test(value)) return null;
  const code = value.toUpperCase();
  return ZERO_DECIMAL_CURRENCIES.has(code) || REFUND_TWO_DECIMAL_CURRENCIES.has(code) ? code : null;
}

/** Refunds use numeric minor units. Older approvals can have the same amount as a digit string. */
export function formatApprovalAmount(item: Pick<ApprovalItem, "action" | "params">): string | null {
  const { amountMinor, currency } = item.params ?? {};
  if (item.action === "cm.payment.refund") return formatRefundAmount(amountMinor, currency);
  return typeof currency === "string" && typeof amountMinor === "string" && /^\d+$/.test(amountMinor)
    ? formatMoney(amountMinor, currency) : null;
}

// GraphQL refunds can store the amount without the order currency. Never substitute the shop default.
export function formatRefundAmount(amountMinor: unknown, currency: unknown, part: "refund" | "shipping" = "refund"): string | null {
  const amount = typeof amountMinor === "string" && /^\d+$/.test(amountMinor) ? Number(amountMinor) : amountMinor;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0 || (amount === 0 && part === "refund")) return null;
  const code = typeof currency === "string" && /^[a-z]{3}$/i.test(currency) ? currency.toUpperCase() : null;
  if (!code || (!ZERO_DECIMAL_CURRENCIES.has(code) && !REFUND_TWO_DECIMAL_CURRENCIES.has(code))) {
    const reason = currency == null || currency === "" ? "currency not recorded" : "currency scale unavailable";
    return `${formatInt(amount)} minor ${amount === 1 ? "unit" : "units"} (${reason})`;
  }
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return formatMoney(amount, code);

  // Dividing a large safe integer by 100 can round to a different cent.
  const minor = BigInt(amount);
  const fraction = String(minor % 100n).padStart(2, "0");
  const formatter = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: code,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return formatter.formatToParts(minor / 100n)
    .map(part => part.type === "fraction" ? fraction : part.value)
    .join("");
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
  const tz = safeTimeZone(timeZone);
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: tz,
    timeZoneName: "short",
  }).format(d);
}

export function formatDateShort(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const tz = safeTimeZone(timeZone);
  return new Intl.DateTimeFormat("en-US", {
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

/** Relative dates for lists ("Today at 2:24 pm", "Yesterday", "Dec 3"). */
export function formatRelativeDate(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const startOfDay = (x: Date) => Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate());
  const diffDays = Math.round((startOfDay(now) - startOfDay(d)) / 86_400_000);
  const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "UTC" })
    .format(d)
    .toLowerCase();
  if (diffDays === 0) return `Today at ${time}`;
  if (diffDays === 1) return `Yesterday at ${time}`;
  const sameYear = d.getUTCFullYear() === now.getUTCFullYear();
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    timeZone: "UTC",
  }).format(d);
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
