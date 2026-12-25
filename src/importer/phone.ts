// Phone normalization for Shopify and canonical customer/address imports.
// Commerce's core Admin and Storefront writes enforce strict E.164 / address phone validation;
// live Shopify exports and delta feeds frequently carry locally formatted US/CA numbers or
// unparseable strings (extensions, placeholders, local non-NANP numbers without country code).
// Normalize what can unambiguously become E.164 and omit the rest with a non-fatal warning so
// a bad phone never rejects an entire customer record.
import { normalizePhone } from "../customer/profile-input.ts";

export type ImportedPhoneResult = {
  phone: string | null;
  dropped: boolean;
};

const NANP_COUNTRIES = new Set(["US", "CA"]);
const PHONE_SEPARATORS = /[\s().\-\u2010-\u2015\u2212]/g;

/**
 * Normalizes an imported customer or address phone number to Commerce's strict E.164 format.
 * - Preserves valid E.164 numbers (`+` followed by 7-15 digits, stripping spaces, dashes, parens, and dots).
 * - Upgrades 10-digit numbers and leading-1 11-digit numbers to `+1XXXXXXXXXX` when `countryCode` is `US` or `CA`.
 * - Drops unparseable or non-E.164 values (`phone: null, dropped: true`) so they never trigger HTTP 400.
 */
export function normalizeImportedPhone(
  raw: string | null | undefined,
  countryCode?: string | null,
): ImportedPhoneResult {
  if (typeof raw !== "string") return { phone: null, dropped: false };
  const trimmed = raw.trim();
  if (!trimmed) return { phone: null, dropped: false };

  const compact = trimmed.replace(PHONE_SEPARATORS, "");
  const direct = normalizePhone(compact);
  if (direct) return { phone: direct, dropped: false };

  const country = countryCode?.trim().toUpperCase() ?? "";
  if (NANP_COUNTRIES.has(country)) {
    if (/^\d{10}$/.test(compact)) {
      const e164 = normalizePhone(`+1${compact}`);
      if (e164) return { phone: e164, dropped: false };
    }
    if (/^1\d{10}$/.test(compact)) {
      const e164 = normalizePhone(`+${compact}`);
      if (e164) return { phone: e164, dropped: false };
    }
  }

  return { phone: null, dropped: true };
}

/** Records a PII-free warning once on a draft's warning list. */
export function addUniqueWarning(warnings: string[], message: string): void {
  if (!warnings.includes(message)) warnings.push(message);
}
