// Money as integer minor units with its currency, and the conversions to decimal text and to Stripe amounts. Everything reads the currency
// table (currencies.ts) and refuses a code the table does not hold. No step goes through a float.
import { adyenCurrency, currency, CurrencyError } from "./currencies.ts";
import type { CurrencyCode } from "./currencies.ts";
import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

export type Money = Readonly<{ minor: bigint; currency: CurrencyCode }>;

/** An amount in `code`. Throws CurrencyError for a code the table does not hold. */
export function money(minor: bigint, code: string): Money {
  return Object.freeze({ minor, currency: currency(code).code });
}

/** The sum of amounts in one currency. Sums of a list are written here, not where the list is read. */
export const sumMinor = (amounts: readonly bigint[]): bigint => amounts.reduce((total, a) => total + a, 0n);
/** sumMinor in SQL: amounts in minor units of one currency, each a bigint expression. */
export const sumMinorSql = (amounts: [SQLWrapper, ...SQLWrapper[]]): SQL => sql`(${sql.join(amounts, sql` + `)})`;
/** The same amount with its sign turned: a reversal is the sale with the sign flipped. */
export const negateMinor = (minor: bigint): bigint => -minor;
/** `from` less each of `amounts`, in order. */
export const subtractMinor = (from: bigint, ...amounts: readonly bigint[]): bigint => amounts.reduce((rest, a) => rest - a, from);
/** The smaller of two amounts. */
export const minMinor = (a: bigint, b: bigint): bigint => (a < b ? a : b);
/** The larger of two amounts. */
export const maxMinor = (a: bigint, b: bigint): bigint => (a > b ? a : b);
/** The amount, or 0 when it is below 0. */
export const positiveMinor = (minor: bigint): bigint => (minor > 0n ? minor : 0n);
/** An amount (a bigint, or its digits as JSON holds them) as a JavaScript number, for a field that holds one. Number(minor): exact up to 2^53. */
export const minorAsNumber = (minor: bigint | string): number => Number(minor);
/** An amount a field holds as a JavaScript number (a Stripe line amount), as a bigint. Throws on a number that is not a whole count of minor units. */
export const numberAsMinor = (minor: number): bigint => BigInt(minor);
/** An amount times a count or a factor (a unit price times a quantity). */
export const multiplyMinor = (minor: bigint, by: bigint): bigint => minor * by;
/** An amount times `part` over `whole`, truncated toward zero (bigint division). */
export const shareMinor = (minor: bigint, part: bigint, whole: bigint): bigint => (minor * part) / whole;
/** An amount times `part` over `whole`, rounded half up when every operand is 0 or more: (minor * part + whole / 2) / whole, truncated. */
export const shareMinorRounded = (minor: bigint, part: bigint, whole: bigint): bigint => (minor * part + whole / 2n) / whole;

const pow10 = (n: number) => 10n ** BigInt(n);

/** Decimal text in the currency's major unit to minor units: "12.50" USD -> 1250n, "500" JPY -> 500n. Refuses more decimals than the currency has. */
export function toMinor(major: string, code: string): bigint {
  const { exponent } = currency(code);
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(major.trim());
  if (!m) throw new CurrencyError(`not a decimal amount: ${major}`);
  const fraction = m[3] ?? "";
  if (fraction.length > exponent) throw new CurrencyError(`${code} has ${exponent} decimals; ${major} has ${fraction.length}`);
  const n = BigInt(m[2] + fraction.padEnd(exponent, "0"));
  return m[1] ? -n : n;
}

/** Minor units to decimal text with every decimal the currency has: 1250n USD -> "12.50", 500n JPY -> "500". */
export function fromMinor(minor: bigint, code: string): string {
  const { exponent } = currency(code);
  const digits = (minor < 0n ? -minor : minor).toString().padStart(exponent + 1, "0");
  const sign = minor < 0n ? "-" : "";
  return exponent === 0 ? `${sign}${digits}` : `${sign}${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`;
}

/** Stripe's exponent less the table's: +2 for ISK and UGX, -2 for MGA, 0 for the rest. Throws for a currency Stripe takes no amount in. */
function stripeShift(code: string): number {
  const c = currency(code);
  if (c.stripeExponent === null) throw new CurrencyError(`Stripe takes no amount in ${c.code}`);
  return c.stripeExponent - c.exponent;
}

/** The `amount` Stripe takes for `minor` units. Refuses an amount Stripe cannot take exactly (MGA in part-ariary) or past 2^53. */
export function toStripeAmount(minor: bigint, code: string): number {
  const shift = stripeShift(code);
  if (shift < 0 && minor % pow10(-shift) !== 0n) throw new CurrencyError(`Stripe takes whole units of ${code}; ${minor} minor units is not one`);
  const amount = shift >= 0 ? minor * pow10(shift) : minor / pow10(-shift);
  if (amount > BigInt(Number.MAX_SAFE_INTEGER) || amount < -BigInt(Number.MAX_SAFE_INTEGER)) throw new CurrencyError(`${amount} is past the largest Stripe amount`);
  return Number(amount);
}

/** Minor units for a Stripe `amount`. Refuses a fractional amount and one that is not whole minor units (ISK 550 is 5.5 krónur). */
export function fromStripeAmount(amount: number | bigint, code: string): bigint {
  if (typeof amount === "number" && !Number.isSafeInteger(amount)) throw new CurrencyError(`a Stripe amount is a whole number; got ${amount}`);
  const shift = stripeShift(code);
  const n = BigInt(amount);
  if (shift > 0 && n % pow10(shift) !== 0n) throw new CurrencyError(`${n} is not whole minor units of ${code} at Stripe`);
  return shift >= 0 ? n / pow10(shift) : n * pow10(-shift);
}

/** Adyen's exponent less the ISO one: +2 for CLP and ISK, -2 for CVE and IDR, 0 for the rest (three-decimal BHD/KWD included). */
function adyenShift(code: string): { code: string; shift: number } {
  const c = adyenCurrency(code);
  return { code: c.code, shift: c.adyenExponent - c.exponent };
}
const SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * The `amount` object Adyen's Checkout API takes for `minor` ISO minor units: `{ value, currency }`. Refuses a currency it cannot read, an amount
 * Adyen cannot take exactly (CVE or IDR in part-units) and a value past 2^53.
 */
export function toAdyenAmount(minor: bigint, code: string): { value: number; currency: string } {
  if (typeof minor !== "bigint") throw new CurrencyError("an amount is a bigint of minor units");
  const { code: upper, shift } = adyenShift(code);
  if (shift < 0 && minor % pow10(-shift) !== 0n) throw new CurrencyError(`Adyen takes whole units of ${upper}; ${minor} minor units is not one`);
  const value = shift >= 0 ? minor * pow10(shift) : minor / pow10(-shift);
  if (value > SAFE || value < -SAFE) throw new CurrencyError(`${value} is past the largest Adyen amount`);
  return { value: Number(value), currency: upper };
}

/** ISO minor units for an Adyen `value` in `code`. Refuses a fraction, an unsafe integer and a value that is not whole minor units (ISK 550). */
export function fromAdyenAmount(value: number | bigint, code: string): bigint {
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new CurrencyError(`an Adyen amount is a safe whole number; got ${value}`);
  if (typeof value !== "number" && typeof value !== "bigint") throw new CurrencyError("an Adyen amount is a number");
  const { code: upper, shift } = adyenShift(code);
  const n = BigInt(value);
  if (n > SAFE || n < -SAFE) throw new CurrencyError(`${n} is past the largest Adyen amount`);
  if (shift > 0 && n % pow10(shift) !== 0n) throw new CurrencyError(`${n} is not whole minor units of ${upper} at Adyen`);
  return shift >= 0 ? n / pow10(shift) : n * pow10(-shift);
}

/** Minor units of an Adyen report column's decimal text ("1,234.50" is refused; reports carry plain decimals) at the ISO exponent of `code`. */
export function adyenDecimalMinor(text: string, code: string): bigint {
  const { exponent } = adyenCurrency(code);
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) throw new CurrencyError(`not a decimal amount: ${text}`);
  const fraction = m[3] ?? "";
  if (fraction.length > exponent) throw new CurrencyError(`${code} has ${exponent} decimals; ${text} has ${fraction.length}`);
  const n = BigInt(m[2] + fraction.padEnd(exponent, "0"));
  return m[1] ? -n : n;
}
