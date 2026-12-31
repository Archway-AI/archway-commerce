// Finance screens: the labels, badge tones, date ranges and money text shared by the summary, payouts, transactions and disputes pages.
// Pure, so every mapping is unit tested (tests/unit/finance.test.ts). The engine contract is docs/finance.md.
import type { BadgeTone } from "../components/ui.tsx";
import type { BalanceTransactionType, DisputeStatus, FinanceDispute, FinancePayout, MoneyV2, PayoutStatus } from "./engine-types.ts";
import { fractionDigitsForCurrency, inputToMinor } from "./format.ts";

/** Format the exact decimal string. Never coerce a missing value to zero. */
export function formatMoneyV2(m: MoneyV2 | null | undefined): string {
  if (!m || typeof m.amount !== "string" || !/^-?\d+(?:\.\d+)?$/.test(m.amount) || !/^[A-Z]{3}$/.test(m.currencyCode)) return "—";
  const digits = fractionDigitsForCurrency(m.currencyCode);
  if ((m.amount.split(".")[1]?.length ?? 0) > digits) return "—";
  const formatter = new Intl.NumberFormat("en-US", {
    style: "currency", currency: m.currencyCode, minimumFractionDigits: digits, maximumFractionDigits: digits,
  });
  // Intl accepts decimal strings without losing precision on large balances.
  return formatter.format(m.amount as `${number}`);
}

// The engine defaults a missing group of balance transactions to all zeros.
export function payoutBreakdown({ summary, net }: Pick<FinancePayout, "summary" | "net">) {
  const zero = (value: MoneyV2) => /^-?0(?:\.0+)?$/.test(value.amount);
  return summary && (zero(net) || !Object.values(summary).every(zero)) ? summary : null;
}

/** Fees are positive costs in the ledger. A summary shows their effect on net. */
export function formatFeeEffect(fee: MoneyV2 | null | undefined): string {
  const value = formatMoneyV2(fee);
  if (!fee || value === "—" || /^-?0(?:\.0+)?$/.test(fee.amount)) return value.replace(/^-/, "");
  return fee.amount.startsWith("-") ? value.slice(1) : "−" + value;
}

export function evidenceDeadline(value: string | null, timeZone: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return "Deadline unknown";
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone }).format(new Date(value)) + " " + timeZone;
}

/** The amount's sign, for colouring a negative net. */
export const isNegative = (m: MoneyV2 | null | undefined): boolean => m !== null && m !== undefined && Number(m.amount) < 0;

const PAYOUT_STATUS: Record<PayoutStatus, { label: string; tone: BadgeTone }> = {
  SCHEDULED: { label: "Scheduled", tone: "neutral" },
  IN_TRANSIT: { label: "In transit", tone: "warning" },
  PAID: { label: "Paid", tone: "success" },
  FAILED: { label: "Failed", tone: "danger" },
  CANCELED: { label: "Canceled", tone: "neutral" },
};
export const PAYOUT_STATUSES = Object.keys(PAYOUT_STATUS) as PayoutStatus[];

export function payoutStatus(status: string): { label: string; tone: BadgeTone } {
  return PAYOUT_STATUS[status as PayoutStatus] ?? { label: words(status), tone: "neutral" };
}

const TRANSACTION_TYPE: Record<BalanceTransactionType, string> = {
  CHARGE: "Charge",
  REFUND: "Refund",
  DISPUTE_WITHDRAWAL: "Chargeback",
  DISPUTE_REVERSAL: "Chargeback reversal",
  ADJUSTMENT: "Adjustment",
  STRIPE_FEE: "Stripe fee",
  TRANSFER: "Payout",
  TRANSFER_FAILURE: "Payout failure",
  TRANSFER_CANCEL: "Payout canceled",
  REFUND_FAILURE: "Refund failure",
};
export const TRANSACTION_TYPES = Object.keys(TRANSACTION_TYPE) as BalanceTransactionType[];

export function transactionTypeLabel(type: string): string {
  return TRANSACTION_TYPE[type as BalanceTransactionType] ?? words(type);
}

/** Money coming in is plain; a chargeback or a failure is called out. */
export function transactionTypeTone(type: string): BadgeTone {
  switch (type) {
    case "CHARGE":
    case "DISPUTE_REVERSAL":
      return "success";
    case "DISPUTE_WITHDRAWAL":
    case "REFUND_FAILURE":
    case "TRANSFER_FAILURE":
      return "danger";
    default:
      return "neutral";
  }
}

const DISPUTE_STATUS: Record<DisputeStatus, { label: string; tone: BadgeTone }> = {
  NEEDS_RESPONSE: { label: "Needs response", tone: "warning" },
  UNDER_REVIEW: { label: "Under review", tone: "info" },
  CHARGE_REFUNDED: { label: "Charge refunded", tone: "neutral" },
  ACCEPTED: { label: "Accepted", tone: "neutral" },
  WON: { label: "Won", tone: "success" },
  LOST: { label: "Lost", tone: "danger" },
};
export const DISPUTE_STATUSES = Object.keys(DISPUTE_STATUS) as DisputeStatus[];

export function disputeStatus(status: string): { label: string; tone: BadgeTone } {
  return DISPUTE_STATUS[status as DisputeStatus] ?? { label: words(status), tone: "neutral" };
}

export const disputeHref = (id: string) => `/finance/disputes/${encodeURIComponent(id)}`;

export const disputeReference = (d: FinanceDispute) => d.providerDisputeId ?? d.stripeDisputeId ?? gidTail(d.id);

export function fraudGuaranteeStatusLabel(status: string): string {
  return ["submitted", "won", "lost"].includes(status) ? `Claim ${status}` : words(status);
}

export function disputeProviderLabel(provider = "stripe"): string {
  if (provider === "paypal") return "PayPal";
  if (provider === "nmi") return "NMI";
  if (provider === "authorizenet") return "Authorize.Net";
  if (provider === "nofraud") return "NoFraud";
  return words(provider);
}

export const disputeTypeLabel = (type: string): string => (type === "INQUIRY" ? "Inquiry" : type === "CHARGEBACK" ? "Chargeback" : words(type));

/** Convert Stripe reason codes such as "product_not_received" to labels such as "Product not received". */
export function disputeReasonLabel(reason: string | null | undefined): string {
  return reason ? words(reason) : "—";
}

function words(s: string): string {
  const spaced = s.toLowerCase().replace(/_/g, " ").trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Evidence is only chased while the dispute waits for the shop; a closed one shows its date and nothing more. */
export const awaitsEvidence = (status: string): boolean => status === "NEEDS_RESPONSE";

const DAY_MS = 86_400_000;

/** "Due in 3 days", "Due today", "Overdue by 2 days"; empty when there is no date. Whole days by the clock, not the calendar. */
export function evidenceDueText(dueBy: string | null | undefined, now: Date): string {
  if (!dueBy) return "";
  const due = new Date(dueBy).getTime();
  if (Number.isNaN(due)) return "";
  const days = Math.ceil((due - now.getTime()) / DAY_MS);
  if (due < now.getTime()) {
    const late = Math.max(1, Math.floor((now.getTime() - due) / DAY_MS));
    return `Overdue by ${late} ${late === 1 ? "day" : "days"}`;
  }
  if (days <= 0) return "Due today";
  return `Due in ${days} ${days === 1 ? "day" : "days"}`;
}

// ── Date ranges ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export const FINANCE_RANGES = {
  "7d": { label: "Last 7 days", days: 7 },
  "30d": { label: "Last 30 days", days: 30 },
  "90d": { label: "Last 90 days", days: 90 },
} as const;
export type FinanceRangeKey = keyof typeof FINANCE_RANGES;

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A YYYY-MM-DD that names a real day, or null. */
export function parseDay(value: string | undefined): string | null {
  const m = DAY.exec(value ?? "");
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === value ? (value as string) : null;
}

export type FinanceRange = { key: FinanceRangeKey | "custom"; from: string; to: string; label: string };

const iso = (d: Date) => d.toISOString().slice(0, 10);

/**
 * The summary's period. `from` and `to` (both real days, from not after to) make a custom range; otherwise `range` picks a preset
 * and the default is the last 30 days, which is also what the engine answers when no dates are sent.
 */
export function resolveFinanceRange(params: Record<string, string>, now: Date): FinanceRange {
  const from = parseDay(params.from);
  const to = parseDay(params.to);
  if (from && to && from <= to) return { key: "custom", from, to, label: `${from} to ${to}` };
  const key: FinanceRangeKey = params.range !== undefined && params.range in FINANCE_RANGES ? (params.range as FinanceRangeKey) : "30d";
  const { days, label } = FINANCE_RANGES[key];
  return { key, from: iso(new Date(now.getTime() - (days - 1) * DAY_MS)), to: iso(now), label };
}

// ── Payouts split view: weeks, tabs ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** The calendar day (YYYY-MM-DD) an instant falls on in the shop's timezone. */
export function localDay(iso: string | Date, timeZone: string): string {
  const d = typeof iso === "string" ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

const utcDay = (day: string) => new Date(`${day}T00:00:00Z`);

/** The Monday on or before a day (both YYYY-MM-DD). */
export function weekStart(day: string): string {
  const d = utcDay(day);
  const back = (d.getUTCDay() + 6) % 7;
  return iso(new Date(d.getTime() - back * DAY_MS));
}

const SHORT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const DAY_OF_MONTH = new Intl.DateTimeFormat("en-US", { day: "numeric", timeZone: "UTC" });

/** "Dec 1 – 7" within a month, "Nov 30 – Dec 6" across two. */
export function weekLabel(monday: string): string {
  const start = utcDay(monday);
  const end = new Date(start.getTime() + 6 * DAY_MS);
  const sameMonth = start.getUTCMonth() === end.getUTCMonth();
  return `${SHORT.format(start)} – ${sameMonth ? DAY_OF_MONTH.format(end) : SHORT.format(end)}`;
}

export type WeekGroup<T> = { key: string; label: string; items: T[] };
export type DayGroup<T> = { day: string; items: T[] };

/** Groups rows (already newest first) by the week of their date, keeping their order. */
export function groupByWeek<T>(items: readonly T[], dateOf: (item: T) => string, timeZone: string): WeekGroup<T>[] {
  const groups: WeekGroup<T>[] = [];
  for (const item of items) {
    const day = localDay(dateOf(item), timeZone);
    if (!day) continue;
    const key = weekStart(day);
    let g = groups.find((x) => x.key === key);
    if (!g) {
      g = { key, label: weekLabel(key), items: [] };
      groups.push(g);
    }
    g.items.push(item);
  }
  return groups;
}

/** Groups rows within a week (already newest first) by calendar day in the shop timezone. */
export function groupByLocalDay<T>(items: readonly T[], dateOf: (item: T) => string, timeZone: string): DayGroup<T>[] {
  const groups: DayGroup<T>[] = [];
  for (const item of items) {
    const day = localDay(dateOf(item), timeZone);
    if (!day) continue;
    let g = groups.find((x) => x.day === day);
    if (!g) {
      g = { day, items: [] };
      groups.push(g);
    }
    g.items.push(item);
  }
  return groups;
}

export const TRANSACTION_TABS = [
  { key: "all", label: "All" },
  { key: "today", label: "Today" },
  { key: "week", label: "This week" },
  { key: "month", label: "This month" },
] as const;
export type TransactionTab = (typeof TRANSACTION_TABS)[number]["key"];

export const parseTab = (value: string | undefined): TransactionTab => TRANSACTION_TABS.find((t) => t.key === value)?.key ?? "all";

/** Whether an instant falls in a tab's window: today, this week (Monday on) or this month, by the shop's calendar. */
export function inTab(tab: TransactionTab, iso: string, now: Date, timeZone: string): boolean {
  if (tab === "all") return true;
  const day = localDay(iso, timeZone);
  const today = localDay(now, timeZone);
  if (!day) return false;
  if (tab === "today") return day === today;
  if (tab === "week") return weekStart(day) === weekStart(today);
  return day.slice(0, 7) === today.slice(0, 7);
}

// ── Ids, sums, links ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The id part of a Shopify gid ("gid://shopify/ShopifyPaymentsPayout/7" -> "7"), which is what the detail URLs carry. */
export const gidTail = (gid: string): string => gid.slice(gid.lastIndexOf("/") + 1);

/** The sum of amounts in one currency, kept exact by adding minor units. Empty list: null. */
export function sumMoney(list: readonly MoneyV2[]): MoneyV2 | null {
  const first = list[0];
  if (!first || list.some(m => m.currencyCode !== first.currencyCode || formatMoneyV2(m) === "—")) return null;
  const minor = list.reduce((n, m) => n + inputToMinor(m.amount, first.currencyCode), 0);
  const digits = fractionDigitsForCurrency(first.currencyCode);
  return { amount: (minor / 10 ** digits).toFixed(digits), currencyCode: first.currencyCode };
}

/** The amount in the shop's currency, else the first one: balances come per currency, and most shops hold one. */
export function pickCurrency(list: readonly MoneyV2[], currency: string): MoneyV2 | null {
  return list.find((m) => m.currencyCode.toUpperCase() === currency.toUpperCase()) ?? list[0] ?? null;
}

/** An https link to another site, or null: the dashboard link comes from the engine, and a javascript: or data: URL must never become an href. */
export function safeExternalUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** Whether this sign-in is shown finance: an owner, or a key whose /me scopes hold `finance`. The engine decides again on every read. */
export const canViewFinance = (principal: { role: string; scopes?: readonly string[] | undefined }): boolean =>
  principal.role === "owner" || (principal.scopes ?? []).includes("finance");

/** A filter change starts at the first transaction, keeping the other active criteria. */
export function transactionHref(params: Record<string, string>, patch: Record<string, string>): string {
  const merged = { ...params, ...patch };
  const query = new URLSearchParams();
  for (const key of ["type", "from", "to", "payoutId"]) if (merged[key]) query.set(key, merged[key]);
  return "/finance/transactions" + (query.size ? "?" + query : "");
}
