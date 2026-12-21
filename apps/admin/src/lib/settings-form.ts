// Pure helpers for the settings pages (General, Policies, Checkout, Customer accounts). No React here, so the unit tests can reach them.
import { fractionDigitsForCurrency } from "./format.ts";

export type UserError = { field?: string[] | null; message: string; code?: string };

/** The keys of `current` whose value differs from `initial`. Compares by JSON, so nested objects (the address) work. */
export function changedKeys<T extends Record<string, unknown>>(initial: T, current: T): (keyof T)[] {
  return (Object.keys(current) as (keyof T)[]).filter((k) => JSON.stringify(initial[k] ?? null) !== JSON.stringify(current[k] ?? null));
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * What a form shows when the page's data lands (after a save asked the page to refresh, or after Reload). `base` is what the form last took as saved
 * (the values the last save sent), `values` is what is on screen, `opened` is the data that landed.
 *
 * A field the user edited since that save (its value is not `base`'s) keeps the value on screen, so a refresh that lands after "Saved" never wipes what
 * the user typed next; every other field takes the server's, and the landed data becomes the new `base`. That holds only while the server still has,
 * for each edited field, what the form based its edit on. When it does not (`moved` names those fields), someone else changed a field the user is
 * editing: the edit was made without seeing their change, and the form must not take on the page's newer version, which would let the next save write
 * over it. Nothing is taken then (`values` and `base` come back as they were), and the form shows the conflict until the user reloads.
 */
export function landedValues<T extends Record<string, unknown>>(opened: T, base: T, values: T): { values: T; base: T; moved: (keyof T)[] } {
  const edited = changedKeys(base, values);
  const moved = edited.filter((k) => !sameValue(opened[k], base[k]));
  if (moved.length) return { values, base, moved };
  return { values: { ...opened, ...Object.fromEntries(edited.map((k) => [k, values[k]])) }, base: opened, moved };
}

/** Preview the order number with the current prefix and suffix. The defaults produce #1001. */
export function orderIdPreview(prefix: string, suffix: string, number = 1001): string {
  return `${prefix}${number}${suffix}`;
}

/** Shows a money format with `amount` (minor units of `currency`) filled in, as the shop's prices will appear: "${{amount}}" becomes "$10.00". */
export function moneyFormatPreview(format: string, amount = 1000, currency = "USD"): string {
  const digits = fractionDigitsForCurrency(currency);
  const major = amount / 10 ** digits;
  const grouped = (n: number, sep: string, dec: string) => {
    const [whole = "0", frac] = n.toFixed(digits).split(".");
    return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, sep)}${frac === undefined ? "" : `${dec}${frac}`}`;
  };
  return format
    .replace(/\{\{\s*amount_no_decimals\s*\}\}/g, String(Math.round(major)))
    .replace(/\{\{\s*amount_with_comma_separator\s*\}\}/g, grouped(major, ".", ","))
    .replace(/\{\{\s*amount_with_space_separator\s*\}\}/g, grouped(major, " ", ","))
    .replace(/\{\{\s*amount_with_apostrophe_separator\s*\}\}/g, grouped(major, "'", "."))
    .replace(/\{\{\s*amount_with_period_separator\s*\}\}/g, grouped(major, ".", ","))
    .replace(/\{\{\s*amount\s*\}\}/g, grouped(major, ",", "."));
}

/** A field's own message from the engine's userErrors, keyed by its whole path ("address.city") and by its first part ("address"). */
export function errorsByField(errors: readonly UserError[] | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of errors ?? []) {
    const path = e.field ?? [];
    out[path.length ? path.join(".") : "_"] ??= e.message;
    out[path[0] ?? "_"] ??= e.message;
  }
  return out;
}

/** The engine says 409 with this text when the version the page read is behind (src/admin: requireVersion). */
export const isVersionConflict = (status: number) => status === 409;

export const WEIGHT_UNIT_LABELS = { GRAMS: "Gram (g)", KILOGRAMS: "Kilogram (kg)", OUNCES: "Ounce (oz)", POUNDS: "Pound (lb)" } as const;
export const UNIT_SYSTEM_LABELS = { METRIC_SYSTEM: "Metric system", IMPERIAL_SYSTEM: "Imperial system" } as const;

export const POLICY_ORDER = [
  "REFUND_POLICY", "PRIVACY_POLICY", "TERMS_OF_SERVICE", "SHIPPING_POLICY", "CONTACT_INFORMATION", "LEGAL_NOTICE", "TERMS_OF_SALE", "SUBSCRIPTION_POLICY",
] as const;
export type PolicyType = (typeof POLICY_ORDER)[number];
export const POLICY_LABELS: Record<PolicyType, { title: string; help: string }> = {
  REFUND_POLICY: { title: "Refund policy", help: "Tell customers how returns and refunds work." },
  PRIVACY_POLICY: { title: "Privacy policy", help: "Explain what customer data you collect and how you use it." },
  TERMS_OF_SERVICE: { title: "Terms of service", help: "The rules for using your store." },
  SHIPPING_POLICY: { title: "Shipping policy", help: "Delivery times, carriers and costs." },
  CONTACT_INFORMATION: { title: "Contact information", help: "How customers can reach you." },
  LEGAL_NOTICE: { title: "Legal notice", help: "Your company name and registration details." },
  TERMS_OF_SALE: { title: "Terms of sale", help: "The terms of each purchase." },
  SUBSCRIPTION_POLICY: { title: "Subscription policy", help: "How subscriptions renew, change and cancel." },
};
