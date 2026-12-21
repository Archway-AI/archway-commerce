// Splitting an amount into parts by weight, each part at most its cap, so that the parts add up to the whole to the minor unit.
import { currency } from "./currencies.ts";
import type { Money } from "./money.ts";

/**
 * `amount` shared out in proportion to `weights`, no part above its cap (null: no cap). A part whose share would pass its cap gets the cap
 * and the rest is shared again among the others. The units left after rounding down go one each to the largest remainders, the lower index
 * first on a tie. The parts always add up to `amount`; a part of weight 0 gets nothing.
 *
 * Refuses (RangeError) a negative amount or weight, caps that do not match the weights, and an amount the caps of the weighted parts cannot
 * hold. Refuses (CurrencyError) a currency the table does not hold.
 */
export function allocate(amount: Money, weights: readonly bigint[], caps: readonly (bigint | null)[] = weights.map(() => null)): bigint[] {
  currency(amount.currency);
  const whole = amount.minor;
  if (whole < 0n) throw new RangeError(`allocate takes an amount of 0 or more; got ${whole}`);
  if (caps.length !== weights.length) throw new RangeError(`${weights.length} weights but ${caps.length} caps`);
  if (weights.some((w) => w < 0n) || caps.some((c) => c !== null && c < 0n)) throw new RangeError("weights and caps are 0 or more");

  const parts = weights.map(() => 0n);
  let active = weights.flatMap((w, i) => (w > 0n ? [i] : []));
  const capacity = active.some((i) => caps[i] === null) ? null : active.reduce((s, i) => s + (caps[i] as bigint), 0n);
  if (whole > 0n && (active.length === 0 || (capacity !== null && capacity < whole))) {
    throw new RangeError(`${whole} cannot be shared out: the weighted parts hold ${active.length ? capacity : 0n}`);
  }

  // Parts whose share passes their cap take the cap; the rest is shared again among the others, until no share passes a cap.
  let rest = whole;
  for (;;) {
    const total = active.reduce((s, i) => s + weights[i], 0n);
    const over = active.filter((i) => caps[i] !== null && rest * weights[i] > (caps[i] as bigint) * total);
    if (!over.length) break;
    for (const i of over) { parts[i] = caps[i] as bigint; rest -= parts[i]; }
    active = active.filter((i) => !over.includes(i));
  }

  const total = active.reduce((s, i) => s + weights[i], 0n);
  if (total === 0n) return parts;
  let left = rest;
  for (const i of active) { parts[i] = (rest * weights[i]) / total; left -= parts[i]; }
  const byRemainder = [...active].sort((a, b) => {
    const ra = (rest * weights[a]) % total, rb = (rest * weights[b]) % total;
    return ra === rb ? a - b : ra > rb ? -1 : 1;
  });
  for (const i of byRemainder.slice(0, Number(left))) parts[i] += 1n;
  return parts;
}

/**
 * `total` split over `weights` by largest remainder, the lower index first on a tie: the parts add up to `total` exactly. A zero total or weights
 * that sum to zero give every part 0. Unlike `allocate` it takes no currency and no caps.
 */
export function allocateByWeight(total: bigint, weights: readonly bigint[]): bigint[] {
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (total === 0n || sum === 0n) return weights.map(() => 0n);
  const parts = weights.map((w) => (total * w) / sum);
  let left = total - parts.reduce((a, b) => a + b, 0n);
  const order = weights.map((w, i) => ({ i, rem: (total * w) % sum })).sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.i - b.i));
  for (let k = 0; left > 0n; k = (k + 1) % order.length) { parts[order[k].i] += 1n; left -= 1n; }
  return parts;
}
