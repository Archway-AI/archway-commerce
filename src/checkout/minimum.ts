// Stripe refuses a charge below a minimum per currency (https://docs.stripe.com/currencies#minimum-and-maximum-charge-amounts). A checkout that
// leaves a smaller amount after gift cards would fail at Stripe after the cards were held, so the cards pay less and the amount due is the minimum.
import { fractionDigits } from "../format.ts";

/** The table's amounts in major units, as Stripe prints them. A currency not listed has no minimum known here. */
const MINIMUM_MAJOR: Record<string, number> = {
  USD: 0.5, AED: 2, ARS: 0.5, AUD: 0.5, BRL: 0.5, CAD: 0.5, CHF: 0.5, COP: 0.5, CZK: 15, DKK: 2.5, EUR: 0.5, GBP: 0.3, HKD: 4, HUF: 175,
  IDR: 0.5, ILS: 0.5, INR: 0.5, JPY: 50, KRW: 50, MXN: 10, MYR: 2, NOK: 3, NZD: 0.5, PHP: 0.5, PLN: 2, RON: 2, RUB: 0.5, SEK: 3, SGD: 0.5, THB: 10, ZAR: 0.5,
};

/**
 * What one unit of each currency we sell in is worth in US dollars, roughly (2026-12). Only used to turn a settlement currency's minimum into the
 * charge currency's: Stripe converts a charge into the account's settlement currency and holds it to that currency's minimum, so a CAD 0.50 charge
 * on an account that settles in USD is refused ("$0.50 CAD converts to approximately $0.35 USD"). A margin covers the drift. MXN is rounded weak
 * (20 pesos to the dollar), so an MXN minimum errs high; BRL, CHF, PLN, SEK, NOK and DKK are rounded weak the same way.
 */
const USD_PER_UNIT: Record<string, number> = { USD: 1, CAD: 0.7, EUR: 1.05, GBP: 1.25, AUD: 0.62, MXN: 0.05, BRL: 0.17, CHF: 1.1, PLN: 0.25, SEK: 0.09, NOK: 0.09, DKK: 0.14 };
const FX_MARGIN = 1.2;

/**
 * The smallest charge Stripe takes in this currency, in minor units. Null when the currency is not in Stripe's table.
 * `settlement` is the currency the Stripe account settles in (STRIPE_SETTLEMENT_CURRENCY). When it differs from the charge currency the minimum is the
 * settlement currency's, converted, with a margin: an estimate, since Stripe's rate is the live one. Without it the table's own minimum is used.
 */
export function stripeMinimumMinor(currency: string, settlement?: string): bigint | null {
  const code = currency.toUpperCase();
  const major = MINIMUM_MAJOR[code];
  if (major === undefined) return null;
  const own = BigInt(Math.round(major * 10 ** fractionDigits(code)));
  const home = settlement?.toUpperCase();
  if (!home || home === code || MINIMUM_MAJOR[home] === undefined || !USD_PER_UNIT[code] || !USD_PER_UNIT[home]) return own;
  const needed = (MINIMUM_MAJOR[home] * USD_PER_UNIT[home]) / USD_PER_UNIT[code] * FX_MARGIN;
  const converted = BigInt(Math.ceil(needed * 10 ** fractionDigits(code)));
  return converted > own ? converted : own;
}

/**
 * How much of `total` the gift cards may pay so that what is left for Stripe is either nothing or at least the minimum charge.
 * `wanted` is what the cards would pay (at most `total`). Returns the amount to take, or null when no amount works: the order is too small
 * to leave a chargeable remainder, so the shopper must change the cart or the cards.
 */
export function giftShareFor(total: bigint, wanted: bigint, currency: string, settlement?: string): bigint | null {
  const min = stripeMinimumMinor(currency, settlement);
  const due = total - wanted;
  if (min === null || due === 0n || due >= min) return wanted;
  const share = total - min;
  return share >= 1n ? share : null;
}
