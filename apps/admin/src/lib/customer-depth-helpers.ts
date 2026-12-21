// Pure helpers for the customer timeline, store credit and merge screens. No React, no fetch, no clock: callers pass `now` and a time zone.

import { fractionDigitsForCurrency } from "./format.ts";
import { safeTimeZone } from "./relative.ts";

// ---- money --------------------------------------------------------------------------------------------------------------------------------

const THREE_DECIMAL_CURRENCIES = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

/** The number of minor-unit digits of a currency: 3 for the dinars, 0 for zero-decimal currencies such as JPY, 2 otherwise. */
export function currencyDigits(currency: string): number {
  const code = currency.trim().toUpperCase();
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  return fractionDigitsForCurrency(code);
}

function significantFractionDigits(amount: string | number): number {
  const text = typeof amount === "string" ? amount.trim() : String(amount);
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return 0;
  const dot = text.indexOf(".");
  if (dot < 0) return 0;
  return Math.min(20, text.slice(dot + 1).replace(/0+$/, "").length);
}

/** "12.50", "USD" -> "$12.50". Uses the engine currency table (plus 3-decimal ISO codes) and preserves significant decimals sent by the engine. */
export function formatDecimalMoney(amount: string | number | null | undefined, currency: string): string {
  if (amount === null || amount === undefined || amount === "") return "—";
  const value = Number(amount);
  if (!Number.isFinite(value)) return "—";
  const code = currency && currency.length === 3 ? currency.toUpperCase() : "USD";
  const digits = Math.max(currencyDigits(code), significantFractionDigits(amount));
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(value);
  } catch {
    return `${value.toFixed(digits)} ${code}`;
  }
}

/** "4999", "USD" -> "$49.99". Converts minor units using the currency's decimal places. */
export function formatMinorMoney(minor: string, currency: string): string {
  if (minor === "") return "—";
  const value = Number(minor);
  if (!Number.isFinite(value)) return "—";
  const code = currency && currency.length === 3 ? currency.toUpperCase() : "USD";
  const digits = currencyDigits(code);
  return formatDecimalMoney((value / 10 ** digits).toFixed(digits), code);
}

/** The amount without its sign. Debit entries are stored negative, and the screen shows the kind in words. */
export function absoluteMoney(amount: string | number, currency: string): string {
  if (typeof amount === "string" && amount.trim() === "") return "—";
  const value = Number(amount);
  if (!Number.isFinite(value)) return "—";
  const unsigned = typeof amount === "string" ? amount.trim().replace(/^[+-]/, "") : Math.abs(value);
  return formatDecimalMoney(unsigned, currency);
}

export type AmountResult = { ok: true; amount: string } | { ok: false; message: string };

/** Turns what a person typed ("12.5", "$1,200") into the engine's decimal string ("12.50"), or says what is wrong. */
export function parseMoneyInput(raw: string, currency: string): AmountResult {
  const digits = currencyDigits(currency);
  const storedDigits = fractionDigitsForCurrency(currency.trim());
  let text = raw.trim().replace(/^[^\d.-]+/, "").replace(/\s/g, "");
  if (/^\d{1,3}(,\d{3})+(\.\d*)?$/.test(text)) text = text.replace(/,/g, "");
  if (text === "") return { ok: false, message: "Enter an amount." };
  if (!/^\d+(\.\d+)?$/.test(text)) return { ok: false, message: "Enter an amount such as 12.50." };
  const [whole = "0", fraction = ""] = text.split(".");
  if (/[1-9]/.test(fraction.slice(storedDigits))) {
    return { ok: false, message: storedDigits === 0 ? "Enter a whole amount." : `Use at most ${storedDigits} decimal places.` };
  }
  if (Number(whole) === 0 && Number(fraction || "0") === 0) return { ok: false, message: "Enter an amount greater than 0." };
  if (whole.length > 9) return { ok: false, message: "That amount is too large." };
  return { ok: true, amount: digits === 0 ? whole : `${whole}.${fraction.slice(0, digits).padEnd(digits, "0")}` };
}

/** A `type="date"` value ("2027-01-03") to the end of that day in the browser's time zone, as an ISO string. Null when the day has passed. */
export function expiryToIso(dateValue: string, now: Date): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateValue);
  if (!m) return null;
  const end = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 0);
  if (Number.isNaN(end.getTime()) || end.getMonth() !== Number(m[2]) - 1) return null;
  return end.getTime() > now.getTime() ? end.toISOString() : null;
}

// ---- days and times -----------------------------------------------------------------------------------------------------------------------

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

type DayParts = { year: number; month: number; day: number };

function dayParts(date: Date, timeZone?: string): DayParts | null {
  if (Number.isNaN(date.getTime())) return null;
  const tz = timeZone ? safeTimeZone(timeZone) : undefined;
  const parts = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    ...(tz ? { timeZone: tz } : {}),
  }).formatToParts(date);
  const pick = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const out = { year: pick("year"), month: pick("month"), day: pick("day") };
  return Number.isFinite(out.year) && Number.isFinite(out.month) && Number.isFinite(out.day) ? out : null;
}

/** The calendar day of an instant in a time zone, as "2026-12-07". Empty when the date is not valid. */
export function dayKey(iso: string, timeZone?: string): string {
  const p = dayParts(new Date(iso), timeZone);
  if (!p) return "";
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

function keyToDays(key: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) return null;
  return Math.round(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000);
}

/** "Today", "Yesterday", "Dec 3", or "Dec 3, 2025" for another year. */
export function dayLabel(key: string, todayKey: string): string {
  const d = keyToDays(key);
  const t = keyToDays(todayKey);
  if (d === null || t === null) return "Earlier";
  if (d === t) return "Today";
  if (d === t - 1) return "Yesterday";
  const [year = "", month = "1", day = "1"] = key.split("-");
  const base = `${MONTHS[Number(month) - 1] ?? ""} ${Number(day)}`;
  return year === todayKey.slice(0, 4) ? base : `${base}, ${year}`;
}

export type DayGroup<T> = { key: string; label: string; items: T[] };

/** Groups newest-first items under day headings, keeping their order. */
export function groupByDay<T extends { at: string }>(items: readonly T[], now: Date, timeZone?: string): DayGroup<T>[] {
  const today = dayKey(now.toISOString(), timeZone);
  const groups: DayGroup<T>[] = [];
  for (const item of items) {
    const key = dayKey(item.at, timeZone);
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.items.push(item);
    else groups.push({ key, label: key ? dayLabel(key, today) : "Earlier", items: [item] });
  }
  return groups;
}

/** "2:24 pm" in the given time zone (the browser's when none is given). */
export function formatClockTime(iso: string, timeZone?: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const tz = timeZone ? safeTimeZone(timeZone) : undefined;
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    ...(tz ? { timeZone: tz } : {}),
  })
    .format(d)
    .replace(/\s/g, " ")
    .toLowerCase();
}

/** "Dec 3" or "Dec 3, 2025"; "Today" and "Yesterday" as the timeline does. */
export function formatDayLabel(iso: string, now: Date, timeZone?: string): string {
  const key = dayKey(iso, timeZone);
  return key ? dayLabel(key, dayKey(now.toISOString(), timeZone)) : "—";
}

// ---- timeline -----------------------------------------------------------------------------------------------------------------------------

export type TimelineKind = "event" | "order" | "email" | "consent" | "comment" | "credit";
export type TimelineEntry = {
  id: string;
  kind: TimelineKind;
  at: string;
  summary: string;
  author?: string | undefined;
  orderId?: string | undefined;
};

const CONSENT_SOURCES: Record<string, string> = {
  admin: "by staff",
  import: "from an import",
  checkout: "at checkout",
  storefront_form: "from the storefront form",
};

// A topic name such as "customer_addresses/default" means the engine had no sentence for the event.
const RAW_TOPIC = /^[a-z_]+\/[a-z_]+$/;

export type DisplayTimelineEntry = TimelineEntry & { count?: number | undefined };

/** The sentence a merchant reads. Formats order and store credit money with the admin formatter and expands consent source codes. */
export function presentSummary(entry: Pick<TimelineEntry, "kind" | "summary">): string {
  const s = entry.summary.trim();
  if ((entry.kind === "event" || entry.kind === "email") && RAW_TOPIC.test(s)) return "Customer record updated";
  if (entry.kind === "order") {
    const dec = /^Placed order (.+) \((-?\d+\.\d+) ([A-Z]{3})\)$/.exec(s);
    if (dec) return `Placed order ${dec[1]} for ${formatDecimalMoney(dec[2] ?? "", dec[3] ?? "USD")}`;
    const minor = /^Placed order (.+) \((\d+) ([A-Z]{3})\)$/.exec(s);
    return minor ? `Placed order ${minor[1]} for ${formatMinorMoney(minor[2] ?? "", minor[3] ?? "USD")}` : s;
  }
  if (entry.kind === "consent") {
    const m = /^(.*) \(([a-z_]+)\)$/.exec(s);
    if (!m) return s;
    const where = CONSENT_SOURCES[m[2] ?? ""];
    return where ? `${m[1]} ${where}` : (m[1] ?? s);
  }
  if (entry.kind === "credit") {
    const m = /^(Store credit (?:added|taken)): (\d+(?:\.\d+)?) ([A-Z]{3})$/.exec(s);
    return m ? `${m[1]}: ${formatDecimalMoney(m[2] ?? "", m[3] ?? "USD")}` : s;
  }
  return s;
}

/** Merges consecutive identical `event` entries within a day group (such as repeated "Customer details updated" rows), keeping the newest timestamp. */
export function collapseAdjacentEvents(entries: readonly TimelineEntry[]): DisplayTimelineEntry[] {
  const out: DisplayTimelineEntry[] = [];
  for (const entry of entries) {
    const prev = out[out.length - 1];
    if (
      entry.kind === "event" &&
      prev &&
      prev.kind === "event" &&
      !entry.orderId &&
      !prev.orderId &&
      prev.summary.trim() === entry.summary.trim()
    ) {
      prev.count = (prev.count ?? 1) + 1;
    } else {
      out.push({ ...entry });
    }
  }
  return out;
}

/** The comment POST answers with a bare id, while the feed names comments "comment:<id>". One shape keeps keys and de-duplication consistent. */
export function commentEntryFromPost(comment: { id: string; at: string; summary: string; author?: string | undefined }): TimelineEntry {
  return {
    id: comment.id.startsWith("comment:") ? comment.id : `comment:${comment.id}`,
    kind: "comment",
    at: comment.at,
    summary: comment.summary,
    author: comment.author,
  };
}

/** Adds entries to the front or back of a list without repeating an id. */
export function addEntries(existing: readonly TimelineEntry[], incoming: readonly TimelineEntry[], where: "start" | "end"): TimelineEntry[] {
  const have = new Set(existing.map((e) => e.id));
  const fresh = incoming.filter((e, i) => !have.has(e.id) && incoming.findIndex((x) => x.id === e.id) === i);
  return where === "start" ? [...fresh, ...existing] : [...existing, ...fresh];
}

// ---- engine refusals ----------------------------------------------------------------------------------------------------------------------

export type UserError = { field: string[]; message: string; code?: string | undefined };

/** `callAdminApi` only keeps `data.error` as its message. The per-field refusals are in `data.userErrors`. */
export function userErrorsOf(data: unknown): UserError[] {
  if (typeof data !== "object" || data === null) return [];
  const raw = (data as { userErrors?: unknown }).userErrors;
  if (!Array.isArray(raw)) return [];
  const out: UserError[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const e = item as { field?: unknown; message?: unknown; code?: unknown };
    if (typeof e.message !== "string") continue;
    out.push({
      field: Array.isArray(e.field) ? e.field.filter((f): f is string => typeof f === "string") : [],
      message: e.message,
      ...(typeof e.code === "string" ? { code: e.code } : {}),
    });
  }
  return out;
}

/** Splits refusals into those that belong next to an input (the last field name matches) and the rest. */
export function splitByField(errors: readonly UserError[], names: readonly string[]): { byField: Record<string, string>; other: string[] } {
  const byField: Record<string, string> = {};
  const other: string[] = [];
  for (const e of errors) {
    const last = e.field[e.field.length - 1];
    if (last !== undefined && names.includes(last) && byField[last] === undefined) byField[last] = e.message;
    else other.push(e.message);
  }
  return { byField, other };
}

/** The message to show for a failed call: the first per-field refusal, else the engine's error text. */
export function failureMessage(data: unknown, error: string | null, fallback: string): string {
  const first = userErrorsOf(data)[0];
  return first?.message ?? error ?? fallback;
}

// ---- store credit -------------------------------------------------------------------------------------------------------------------------

export type CreditLot = { expiresAt: string | null; expired: boolean; remaining: { amount: string }; amount: { amount: string } };

/** "Expires Jan 3", "Expired", or "No expiry". */
export function expiryLabel(lot: Pick<CreditLot, "expiresAt" | "expired">, now: Date, timeZone?: string): string {
  if (lot.expired) return "Expired";
  if (!lot.expiresAt) return "No expiry";
  const key = dayKey(lot.expiresAt, timeZone);
  if (!key) return "No expiry";
  const today = dayKey(now.toISOString(), timeZone);
  const label = dayLabel(key, today);
  return label === "Today" || label === "Yesterday" ? `Expires ${label.toLowerCase()}` : `Expires ${label}`;
}

/** What is left of a credit in words: "$5.00 left of $12.50", or "Used up". */
export function remainingLabel(lot: Pick<CreditLot, "remaining" | "amount" | "expired">, currency: string): string {
  const left = Number(lot.remaining.amount);
  if (lot.expired) return `${formatDecimalMoney(lot.amount.amount, currency)} credit`;
  if (!(left > 0)) return "Used up";
  return `${formatDecimalMoney(lot.remaining.amount, currency)} left of ${formatDecimalMoney(lot.amount.amount, currency)}`;
}

// ---- merge --------------------------------------------------------------------------------------------------------------------------------

/** The choices a person made on the merge page. Each id names one of the two customers; note and tags carry the value to keep. */
export type MergeChoices = {
  email?: string | undefined;
  firstName?: string | undefined;
  lastName?: string | undefined;
  phone?: string | undefined;
  defaultAddress?: string | undefined;
  note?: string | undefined;
  tags?: string[] | undefined;
};

const OVERRIDE_KEYS = [
  ["email", "customerIdOfEmailToKeep"],
  ["firstName", "customerIdOfFirstNameToKeep"],
  ["lastName", "customerIdOfLastNameToKeep"],
  ["phone", "customerIdOfPhoneNumberToKeep"],
  ["defaultAddress", "customerIdOfDefaultAddressToKeep"],
] as const;

/** The query string of GET /customers/merge-preview. Choices that were not made are left out, so the engine's defaults apply. */
export function mergePreviewQuery(one: string, two: string, choices: MergeChoices): string {
  const q = new URLSearchParams({ customerOneId: one, customerTwoId: two });
  for (const [key, param] of OVERRIDE_KEYS) {
    const id = choices[key];
    if (id) q.set(param, id);
  }
  if (choices.note !== undefined) q.set("note", choices.note);
  if (choices.tags !== undefined) q.set("tags", choices.tags.join(","));
  return q.toString();
}

/** `overrideFields` of POST /customers/merge, or undefined when nothing was chosen. */
export function mergeOverrideFields(choices: MergeChoices): Record<string, string | string[]> | undefined {
  const out: Record<string, string | string[]> = {};
  for (const [key, param] of OVERRIDE_KEYS) {
    const id = choices[key];
    if (id) out[param] = id;
  }
  if (choices.note !== undefined) out.note = choices.note;
  if (choices.tags !== undefined) out.tags = choices.tags;
  return Object.keys(out).length ? out : undefined;
}

const clean = (v: string | null | undefined): string => (v ?? "").trim();

/** Whether the two customers hold different values, so the page asks which to keep. */
export function valuesDiffer(a: string | null | undefined, b: string | null | undefined): boolean {
  return clean(a) !== clean(b);
}

/** Which customer the engine's default value came from: A, B, or null when it matches neither. */
export function defaultOwner(
  defaultValue: string | null | undefined,
  a: { id: string; value: string | null | undefined },
  b: { id: string; value: string | null | undefined },
): string | null {
  if (clean(defaultValue) === clean(a.value)) return a.id;
  if (clean(defaultValue) === clean(b.value)) return b.id;
  return null;
}

export type AddressLike = {
  address1?: string | null;
  address2?: string | null;
  city?: string | null;
  provinceCode?: string | null;
  zip?: string | null;
  countryCode?: string | null;
};

export function formatAddress(a: AddressLike | null | undefined): string {
  if (!a) return "";
  const street = [a.address1, a.address2].map(clean).filter(Boolean).join(" ");
  const place = [clean(a.city), [clean(a.provinceCode), clean(a.zip)].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return [street, place, clean(a.countryCode)].filter(Boolean).join(", ");
}

export type CustomerNameParts = { email?: string | null; firstName?: string | null; lastName?: string | null };

/** "Jane Doe", or the email when there is no name. Never an id. */
export function customerName(c: CustomerNameParts): string {
  const name = [clean(c.firstName), clean(c.lastName)].filter(Boolean).join(" ");
  return name || clean(c.email) || "Unnamed customer";
}

/** "Jane Doe (jane@example.com)": the name with the email, so two customers with one name can be told apart. */
export function customerLabel(c: CustomerNameParts): string {
  const name = [clean(c.firstName), clean(c.lastName)].filter(Boolean).join(" ");
  const email = clean(c.email);
  return name && email ? `${name} (${email})` : name || email || "Unnamed customer";
}

export type MergeErrorLike = { errorFields: string[]; message: string };

/** Errors that stop the merge for good (red list) apart from those a choice on the page can clear (a note or tags to pick). */
export function splitMergeErrors<T extends MergeErrorLike>(errors: readonly T[]): { blockers: T[]; needsChoice: T[] } {
  const blockers: T[] = [];
  const needsChoice: T[] = [];
  for (const e of errors) (e.errorFields.includes("OVERRIDE_FIELDS") ? needsChoice : blockers).push(e);
  return { blockers, needsChoice };
}

/** The "what moved" lines of a finished merge, in plain words. Zero counts are left out. */
export function describeMoved(moved: Record<string, unknown> | null | undefined): string[] {
  if (!moved) return [];
  const lines: [string, string, string][] = [
    ["orders", "order", "orders"],
    ["draftOrders", "draft order", "draft orders"],
    ["subscriptions", "subscription", "subscriptions"],
    ["addresses", "address", "addresses"],
    ["comments", "comment", "comments"],
    ["consents", "marketing consent record", "marketing consent records"],
    ["storeCredit", "store credit entry", "store credit entries"],
  ];
  const out: string[] = [];
  for (const [key, one, many] of lines) {
    const n = Number(moved[key]);
    if (Number.isFinite(n) && n > 0) out.push(`${n} ${n === 1 ? one : many}`);
  }
  return out;
}
