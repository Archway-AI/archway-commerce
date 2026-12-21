// Money across currencies, as exact integer arithmetic. A rate is a decimal string with at most 10 decimals (db: numeric(20,10)); it is read into
// a bigint scaled by 10^10 so no step goes through a float. Amounts are whole minor units; each conversion is told the exponent of the
// currency it reads and of the one it writes (Exponents), from the currency table (src/money/currencies.ts).
//
// `rate` always means: units of the presentment currency that one major unit of the shop currency buys.
import { sumMinor } from "../money/money.ts";
import { storedExponent } from "../money/currencies.ts";

export type Rounding = "none" | "ends_99" | "ends_95" | "whole_unit";
export const ROUNDINGS: readonly Rounding[] = ["none", "ends_99", "ends_95", "whole_unit"];

/** The exponents of the currency an amount is in (`from`) and of the one it is converted to (`to`). */
export type Exponents = Readonly<{ from: number; to: number }>;

/** The exponents for converting from one currency code to another, as the currency table stores them. */
export const exponentsOf = (from: string, to: string): Exponents => ({ from: storedExponent(from), to: storedExponent(to) });

const SCALE = 10_000_000_000n;
const BASIS = 10_000n;
const pow10 = (n: number) => 10n ** BigInt(n);

/** A rate as scaled integer. Throws on anything that is not a positive decimal with at most 10 decimals. */
export function parseRate(text: string): bigint {
  const match = /^(\d{1,10})(?:\.(\d{1,10}))?$/.exec(text.trim());
  if (!match) throw new RangeError(`not a rate: ${text}`);
  const scaled = BigInt(match[1]) * SCALE + BigInt((match[2] ?? "").padEnd(10, "0"));
  if (scaled <= 0n) throw new RangeError("a rate must be above zero");
  return scaled;
}

/** The rate as the decimal string the database stores. */
export function formatRate(scaled: bigint): string {
  const whole = scaled / SCALE;
  const fraction = (scaled % SCALE).toString().padStart(10, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

/** n / d rounded to the nearest integer, a tie away from zero. d is positive. */
function divRound(n: bigint, d: bigint): bigint {
  const half = d / 2n;
  return n >= 0n ? (n + half) / d : -((-n + half) / d);
}

/** What `amount` shop minor units come to in the presentment currency, to the nearest minor unit. A positive amount is never less than 1 (F3). */
export function convertMinor(amount: bigint, rate: bigint, adjustmentBp: number, ex: Exponents): bigint {
  if (adjustmentBp <= -10_000) throw new RangeError(`an adjustment of ${adjustmentBp} basis points takes the whole price away`);
  const converted = divRound(amount * rate * (BASIS + BigInt(adjustmentBp)) * pow10(ex.to), SCALE * BASIS * pow10(ex.from));
  return amount > 0n && converted === 0n ? 1n : converted;
}

/** What `amount` presentment minor units come to in the shop currency (shop_money), to the nearest minor unit. */
export function toShopMinor(amount: bigint, rate: bigint, ex: Exponents): bigint {
  return divRound(amount * SCALE * pow10(ex.to), rate * pow10(ex.from));
}

/**
 * A converted unit price put on the market's price points (whole units, or x.99 / x.95), in a currency of `exponent` decimals: the nearest
 * point, a tie up, so a price moves by at most half a unit. Zero stays zero (a free item is free everywhere), and a price below the first
 * point (under 1.00, 0.99 or 0.95) is not rounded, so a positive price stays positive (F3). .99 and .95 need a currency with decimals.
 */
export function roundPrice(minor: bigint, rounding: Rounding, exponent: number): bigint {
  if (minor <= 0n || rounding === "none") return minor;
  const unit = pow10(exponent);
  if (rounding !== "whole_unit" && exponent < 2) throw new RangeError(`${rounding} price points need a currency with two or more decimals`);
  const first = rounding === "whole_unit" ? unit : (unit * (rounding === "ends_99" ? 99n : 95n)) / 100n;
  if (minor < first) return minor;
  return divRound(minor - first, unit) * unit + first;
}

/** The unit price of a variant in a market: the shop price converted, adjusted and put on the price points. */
export function marketUnitPrice(shopMinor: bigint, rate: bigint, adjustmentBp: number, rounding: Rounding, ex: Exponents): bigint {
  return roundPrice(convertMinor(shopMinor, rate, adjustmentBp, ex), rounding, ex.to);
}

/**
 * The shop-currency amounts of an order paid in the presentment currency. Each part is converted on its own, and the total is their sum, so
 * the shop-money order adds up the way the presentment order does (a total converted on its own can differ from the sum of converted parts by a unit).
 */
export function shopMoneyOf(parts: { tip?: bigint; subtotal: bigint; discount: bigint; shipping: bigint; tax: bigint }, rate: bigint, ex: Exponents) {
  const subtotal = toShopMinor(parts.subtotal, rate, ex);
  // A discount never takes more than the items cost, in either currency.
  const discount = (() => { const d = toShopMinor(parts.discount, rate, ex); return d > subtotal ? subtotal : d; })();
  const shipping = toShopMinor(parts.shipping, rate, ex);
  const tax = toShopMinor(parts.tax, rate, ex);
  return { subtotal, discount, shipping, tax, total: sumMinor([subtotal - discount + shipping + tax, toShopMinor(parts.tip ?? 0n, rate, ex)]) };
}

/** The shop share of a presentment amount, using the frozen exchange rate when the order total is zero. */
export function shopShare(amount: bigint, total: bigint, shopTotal: bigint, exchangeRate: string, ex: Exponents): bigint {
  return total === 0n ? toShopMinor(amount, parseRate(exchangeRate), ex) : divRound(amount * shopTotal, total);
}

/**
 * Shop-money shares of a run of amounts taken from one order (partial refunds), so that they add up exactly: each is the rounded share of the
 * running sum less what the earlier ones took. Refunding the whole order takes the whole shop total, to the minor unit.
 */
export function shopSharesInRun(amounts: readonly bigint[], total: bigint, shopTotal: bigint, exchangeRate: string, ex: Exponents): bigint[] {
  let sum = 0n;
  let taken = 0n;
  return amounts.map((a) => {
    sum += a;
    const upTo = shopShare(sum, total, shopTotal, exchangeRate, ex);
    const share = upTo - taken;
    taken = upTo;
    return share;
  });
}
