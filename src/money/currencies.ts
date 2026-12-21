// The currency table: for each currency Commerce can hold, the exponent of its minor unit (ISO 4217) and the exponent Stripe's `amount`
// takes. The two differ for ISK and UGX (no minor unit, but Stripe takes them as two-decimal amounts ending in 00) and MGA (two decimals, but
// Stripe takes whole ariary). Every major/minor conversion, Stripe amount and formatted price reads this table.
//
// Sources, both copied into fixtures/ and checked by currencies.test.ts:
// - ISO 4217 list one, published 2026-09-17 (fixtures/iso4217-20261208.json).
// - docs.stripe.com/currencies, read 8 Dec 2026 (fixtures/stripe-currencies-20261208.json): the zero-decimal list, the special cases and the
//   presentment currencies of every country.
//
// Not in the table: the ISO three- and four-decimal currencies (BHD IQD JOD KWD LYD OMR TND, CLF UYW) and the ISO codes with no minor unit
// (metals, XDR, XXX). Commerce has stored every amount in a code it did not know at two decimals; reading those at three would change what
// stored amounts mean, and Stripe's page of 8 Dec gives no rule for three-decimal amounts. They wait for the ledger (MKC: new currencies).
export type CurrencyCode = string & { readonly __currency: unique symbol };
export type Currency = Readonly<{ code: CurrencyCode; exponent: 0 | 2; stripeExponent: 0 | 2 | null }>;

/** ISO 4217 currencies with no minor unit. */
const ISO_ZERO = "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF";
/** ISO 4217 currencies with two decimals. */
const ISO_TWO = `
  AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BMD BND BOB BOV BRL BSD BTN BWP BYN BZD CAD CDF CHE CHF CHW CNY COP COU CRC CUP
  CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GTQ GYD HKD HNL HTG HUF IDR ILS INR IRR JMD KES KGS KHR KPW KYD
  KZT LAK LBP LKR LRD LSL MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MXV MYR MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR
  PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD USN UYU
  UZS VED VES WST XAD XCD XCG YER ZAR ZMW ZWG`;
/** Stripe's zero-decimal list less UGX, which its special cases make a two-decimal amount ending in 00 (as ISK). MGA is here. */
const STRIPE_ZERO = "BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF";
/** Currencies of the table that no country takes as a Stripe presentment currency: Stripe has no amount for them. */
const STRIPE_NONE = "BOV BTN CHE CHW COU CUP ERN GHS IRR KPW MRU MXV SDG SSP STN SVC SYP TMT USN UYI VED VES XAD ZWG";

const codes = (list: string) => new Set(list.trim().split(/\s+/));
const stripeZero = codes(STRIPE_ZERO);
const stripeNone = codes(STRIPE_NONE);
const row = (code: string, exponent: 0 | 2): Currency =>
  Object.freeze({ code: code as CurrencyCode, exponent, stripeExponent: stripeNone.has(code) ? null : stripeZero.has(code) ? 0 : 2 });

export const CURRENCIES: ReadonlyMap<string, Currency> = new Map([
  ...[...codes(ISO_ZERO)].map((c) => [c, row(c, 0)] as const),
  ...[...codes(ISO_TWO)].map((c) => [c, row(c, 2)] as const),
]);

/**
 * Currencies Commerce charges correctly through Stripe: the ones whose Stripe amounts are the shop's minor units as they stand (two decimals,
 * checked against Stripe's currency table and `Intl`). Zero-decimal currencies and the odd ones (ISK, UGX are "two-decimal" at Stripe but shown
 * without decimals; MGA is two-decimal in ISO but whole ariary at Stripe) are not here until each is checked against Stripe and has its own
 * conversion. The checkout, a market and a shop's own currency (shop/currency.ts) are all held to this one list.
 */
export const CHECKOUT_CURRENCIES: readonly string[] = [
  "CAD", "USD", "EUR", "GBP", "AUD", "MXN",
  // Local payment methods that take one currency only: Pix (BRL), BLIK and Przelewy24 (PLN), TWINT (CHF), Swish (SEK), MobilePay (DKK, NOK, SEK, EUR).
  // Each has two decimals in ISO 4217 and at Stripe (in neither Stripe's zero-decimal list nor its special cases), and a row in Stripe's minimum table.
  "BRL", "CHF", "PLN", "SEK", "NOK", "DKK",
];

export function supportsCheckoutCurrency(code: string): boolean {
  return CHECKOUT_CURRENCIES.includes(code);
}

/**
 * ISO 4217's three-decimal currencies (list one of 2026-09-17). They stay out of CURRENCIES, for the reason given at the top of this file: only
 * the Adyen wire (adyenCurrency below) reads them, as ISO minor units, so an amount in one never becomes a Commerce Money.
 */
const ISO_THREE = codes("BHD IQD JOD KWD LYD OMR TND");
/**
 * Where Adyen's minor unit differs from ISO 4217 (docs.adyen.com/development-resources/currency-codes, read 18 Dec 2026): "the decimals in the
 * table on this page are leading" for CLP, CVE, IDR and ISK. Every other code Adyen takes at its ISO exponent.
 */
const ADYEN_EXPONENT: Readonly<Record<string, 0 | 2>> = { CLP: 2, CVE: 0, IDR: 0, ISK: 2 };

export type AdyenCurrency = Readonly<{ code: string; exponent: 0 | 2 | 3; adyenExponent: 0 | 2 | 3 }>;

/**
 * The ISO exponent of the minor units `minor` is held in, and the exponent of Adyen's `value`, for a code in the table or one of ISO's
 * three-decimal currencies. Throws CurrencyError for any other code.
 */
export function adyenCurrency(code: string): AdyenCurrency {
  const upper = code.trim().toUpperCase();
  const known = CURRENCIES.get(upper);
  const exponent = known ? known.exponent : ISO_THREE.has(upper) ? 3 : null;
  if (exponent === null) throw new CurrencyError(`${code} is not a currency Adyen amounts can be read in`);
  return Object.freeze({ code: upper, exponent, adyenExponent: ADYEN_EXPONENT[upper] ?? exponent });
}

/** A currency code the table does not hold, or an amount a currency cannot take. Callers branch on the class. */
export class CurrencyError extends RangeError {
  override name = "CurrencyError";
}

/** The table's row for `code` (upper or lower case: Stripe answers in lower case). Throws CurrencyError for a code the table does not hold. */
export function currency(code: string): Currency {
  const found = CURRENCIES.get(code.trim().toUpperCase());
  if (!found) throw new CurrencyError(`${code} is not a currency Commerce holds`);
  return found;
}

/**
 * The exponent of the minor units Commerce stores for `code`. A code the table does not hold reads at two decimals, as it always has:
 * a shop made before its currency was limited to CHECKOUT_CURRENCIES (shop/currency.ts) may hold any three-letter code, and its stored amounts keep the
 * meaning they were written with.
 * New money code uses currency(), which refuses such a code.
 */
export function storedExponent(code: string): number {
  return CURRENCIES.get(code.trim().toUpperCase())?.exponent ?? 2;
}
