import { exponentsOf, parseRate, shopShare, shopSharesInRun, toShopMinor } from "../markets/convert.ts";
import { allocate } from "./allocate.ts";
import { maxMinor, minMinor, money } from "./money.ts";
import type { Money } from "./money.ts";

type UnitStep = { i: number; quantity: bigint };

const abs = (n: bigint) => n < 0n ? -n : n;
const sum = (parts: readonly bigint[]) => parts.reduce((total, part) => total + part, 0n);

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

function nearestUnitPrices(gross: bigint, steps: UnitStep[], preferred: bigint[]) {
  const basis = steps.reduce((least, step) => step.quantity < least.quantity ? step : least);
  const cap = gross + (basis.quantity - gross % basis.quantity) % basis.quantity;
  type Path = { amount: bigint; step: UnitStep; previous: Path | null };
  const paths = new Map<bigint, Path>([[0n, { amount: 0n, step: basis, previous: null }]]);
  const target = gross % basis.quantity;
  for (const step of steps) {
    if (paths.has(target)) break;
    if (step.quantity % basis.quantity === 0n) continue;
    for (let path of [...paths.values()]) {
      for (let amount = path.amount + step.quantity; amount <= cap; amount += step.quantity) {
        const remainder = amount % basis.quantity;
        const previous = paths.get(remainder);
        if (previous && previous.amount <= amount) break;
        path = { amount, step, previous: path };
        paths.set(remainder, path);
        if (remainder === target) break;
      }
      if (paths.has(target)) break;
    }
  }

  let best = paths.get(0n)!;
  let total = cap;
  for (const path of paths.values()) {
    const below = path.amount <= gross ? path.amount + (gross - path.amount) / basis.quantity * basis.quantity : path.amount;
    for (const candidate of [below, below + basis.quantity]) {
      if (candidate > cap) continue;
      const distance = abs(candidate - gross);
      if (distance < abs(total - gross) || (distance === abs(total - gross) && candidate < total)) {
        best = path;
        total = candidate;
      }
    }
  }

  const units = preferred.map(() => 0n);
  for (let path = best; path.previous; path = path.previous) units[path.step.i] += 1n;
  let left = total - best.amount;
  for (const step of steps) {
    if (step === basis || units[step.i] >= preferred[step.i]) continue;
    const period = basis.quantity / gcd(basis.quantity, step.quantity);
    const wanted = (preferred[step.i] - units[step.i]) / period;
    const affordable = left / (period * step.quantity);
    const added = minMinor(wanted, affordable) * period;
    units[step.i] += added;
    left -= added * step.quantity;
  }
  units[basis.i] = left / basis.quantity;
  return { total, units };
}

type UnitChoice = { unit: bigint; error: bigint };
type SearchBudget = { remaining: number };

const MAX_UNIT_SKEW = 10n;
const EXTENDED_UNIT_SEARCH_BUDGET = 100_000;

function unitsWithin(
  steps: readonly UnitStep[], options: readonly UnitChoice[][], total: bigint, error: bigint, size: number, budget?: SearchBudget,
) {
  const choices = options.map((row) => row.filter((choice) => choice.error <= error));
  if (choices.some((row) => row.length === 0)) return null;
  const low = new Array<bigint>(steps.length + 1).fill(0n);
  const high = [...low];
  for (let i = steps.length - 1; i >= 0; i--) {
    const amounts = choices[i].map(({ unit }) => unit * steps[i].quantity);
    low[i] = low[i + 1] + amounts.reduce(minMinor);
    high[i] = high[i + 1] + amounts.reduce(maxMinor);
  }
  type Path = { unit: bigint; previous: Path | null };
  let paths = new Map<bigint, Path | null>([[0n, null]]);
  for (const [i, step] of steps.entries()) {
    const next = new Map<bigint, Path>();
    for (const [amount, previous] of paths) {
      for (const { unit } of choices[i]) {
        if (budget && --budget.remaining < 0) return null;
        const subtotal = amount + unit * step.quantity;
        const remaining = total - subtotal;
        if (remaining >= low[i + 1] && remaining <= high[i + 1] && !next.has(subtotal)) {
          next.set(subtotal, { unit, previous });
        }
      }
    }
    paths = next;
  }
  let path = paths.get(total);
  if (!path) return null;
  const units = new Array<bigint>(size).fill(0n);
  for (let i = steps.length - 1; path; i--, path = path.previous) units[steps[i].i] = path.unit;
  return units;
}

function minimumSkewUnits(
  steps: readonly UnitStep[], options: readonly UnitChoice[][], total: bigint, maxError: bigint, size: number,
  budget?: SearchBudget,
) {
  const limits = [...new Set(options.flat().map(({ error }) => error).filter((error) => error <= maxError))]
    .sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  let lo = 0;
  let hi = limits.length - 1;
  let units: bigint[] | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = unitsWithin(steps, options, total, limits[mid], size, budget);
    if (budget && budget.remaining < 0) return null;
    if (candidate) {
      units = candidate;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return units;
}

/** Keep exact line totals even when the gross cannot be written as whole minor units per item. */
export function allocateLinePrices(gross: Money, lines: readonly { quantity: number; unitPriceMinor: bigint }[]) {
  const weights = lines.map(({ quantity, unitPriceMinor }) => unitPriceMinor * BigInt(quantity));
  const weight = sum(weights);
  if (weight === 0n) return lines.map(() => ({ total: 0n, unit: 0n }));
  const steps = lines.flatMap(({ quantity, unitPriceMinor }, i) => quantity > 0 && unitPriceMinor > 0n ? [{ i, quantity: BigInt(quantity) }] : []);
  if (steps.every(({ quantity }) => quantity === 1n)) return allocate(gross, weights).map((total) => ({ total, unit: total }));

  const optionsWithin = (skew: bigint) => steps.map(({ i }) => {
    const numerator = gross.minor * lines[i].unitPriceMinor;
    const floor = numerator / weight;
    const lower = maxMinor(0n, floor - skew);
    const choices: UnitChoice[] = [];
    for (let unit = floor + skew; unit >= lower; unit--) {
      choices.push({ unit, error: abs(unit * weight - numerator) });
    }
    return choices.sort((a, b) => a.error === b.error ? 0 : a.error < b.error ? -1 : 1);
  });
  const options = optionsWithin(1n);
  let units = minimumSkewUnits(steps, options, gross.minor, weight, lines.length);
  if (!units) {
    const divisor = steps.reduce((value, { quantity }) => gcd(value, quantity), 0n);
    if (gross.minor % divisor === 0n) {
      units = minimumSkewUnits(steps, optionsWithin(MAX_UNIT_SKEW), gross.minor, MAX_UNIT_SKEW * weight,
        lines.length, { remaining: EXTENDED_UNIT_SEARCH_BUDGET });
    }
  }
  if (units) return units.map((unit, i) => ({ unit, total: unit * BigInt(lines[i].quantity) }));

  const preferred = lines.map(() => 0n);
  for (const [i, step] of steps.entries()) preferred[step.i] = options[i][0].unit;
  const nearest = nearestUnitPrices(gross.minor, steps, preferred);
  const nearby = nearest.total === gross.minor ? nearest.units
    : unitsWithin(steps, options, nearest.total, weight, lines.length) ?? nearest.units;
  const prices = nearby.map((unit, i) => ({ total: unit * BigInt(lines[i].quantity), unit }));
  const residual = gross.minor - nearest.total;
  if (residual === 0n) return prices;

  const eligible = steps.filter(({ i }) => prices[i].total + residual >= 0n);
  const delta = (i: number) => {
    const difference = prices[i].total * weight - gross.minor * weights[i];
    return abs(difference + residual * weight) - abs(difference);
  };
  const receiver = eligible.reduce((best, step) => delta(step.i) < delta(best.i) ? step : best);
  prices[receiver.i].total += residual;
  return prices;
}

function allocateSigned(total: Money, weights: readonly bigint[], convert: (minor: bigint) => bigint) {
  if (total.minor >= 0n && weights.every((weight) => weight >= 0n)) return allocate(total, weights);
  const sum = weights.reduce((amount, weight) => amount + weight, 0n);
  if (sum === 0n) {
    const parts = weights.map(convert);
    const difference = total.minor - parts.reduce((amount, part) => amount + part, 0n);
    const residual = allocate({ ...total, minor: abs(difference) }, weights.map(abs));
    return parts.map((part, i) => part + (difference < 0n ? -residual[i] : residual[i]));
  }
  const denominator = sum < 0n ? -sum : sum;
  const shares = weights.map((weight, i) => {
    const numerator = total.minor * (sum < 0n ? -weight : weight);
    const remainder = ((numerator % denominator) + denominator) % denominator;
    return { i, remainder, floor: (numerator - remainder) / denominator };
  });
  const left = total.minor - shares.reduce((amount, share) => amount + share.floor, 0n);
  const ranked = [...shares].sort((a, b) => a.remainder === b.remainder ? a.i - b.i : a.remainder > b.remainder ? -1 : 1);
  for (const share of ranked.slice(0, Number(left))) share.floor += 1n;
  return shares.map((share) => share.floor);
}

function allocateRefundComponents(
  total: Money, parts: readonly RefundMoneyPart[], convert: (minor: bigint) => bigint, tax: bigint,
) {
  const allocatePart = (minor: bigint, weights: bigint[]) => {
    if (weights.every((weight) => weight === 0n) || (minor < 0n && weights.every((weight) => weight >= 0n))) {
      return weights.map((_, i) => i === weights.length - 1 ? minor : 0n);
    }
    return allocateSigned({ ...total, minor }, weights, convert);
  };
  const taxes = allocatePart(tax, parts.map((part) => part.tax));
  const subtotals = allocatePart(total.minor - tax, parts.map((part) => part.subtotal));
  return taxes.map((tax, i): RefundMoneyPart => ({ tax, subtotal: subtotals[i] }));
}

type OrderMoneyFields = {
  currency: string; shopCurrency: string | null; totalMinor: bigint; shopTotalMinor: bigint | null; exchangeRate: string;
};

export const isMarketOrder = (o: OrderMoneyFields) =>
  o.shopTotalMinor !== null && !!o.shopCurrency && o.shopCurrency.trim() !== o.currency.trim();

export function orderShopMoney(o: OrderMoneyFields) {
  const code = o.shopCurrency?.trim();
  const total = o.shopTotalMinor;
  if (!code || total === null) return null;
  const ex = exponentsOf(o.currency.trim(), code);
  const share = (minor: bigint) => shopShare(minor, o.totalMinor, total, o.exchangeRate, ex);
  const run = (amounts: readonly bigint[], basis = o.totalMinor, shopBasis = total) =>
    shopSharesInRun(amounts, basis, shopBasis, o.exchangeRate, ex);
  /** An amount converted alone at the order's frozen rate. */
  const atRate = (minor: bigint) => toShopMinor(minor, parseRate(o.exchangeRate), ex);
  return { code, share, run, atRate };
}

type PlacedOrder = OrderMoneyFields & {
  taxesIncluded?: boolean; source?: string | null;
  shopSubtotalMinor: bigint | null; shopDiscountMinor: bigint | null; shopTaxMinor: bigint | null; taxMinor: bigint;
};
type PricedLine = {
  id: string; quantity: number; unitPriceMinor: bigint; discountMinor: bigint; taxMinor: bigint;
  addedByEditId: string | null; addedByReturnId: string | null;
};
export const placedLineNet = (line: Pick<PricedLine, "unitPriceMinor" | "quantity" | "discountMinor">) =>
  maxMinor(0n, line.unitPriceMinor * BigInt(line.quantity) - line.discountMinor);

export const placedLineNetUnit = (line: Pick<PricedLine, "unitPriceMinor" | "quantity" | "discountMinor">) =>
  line.quantity > 0 ? placedLineNet(line) / BigInt(line.quantity) : line.unitPriceMinor;

export type ShopLineMoney = { unit: bigint; total: bigint; discount: bigint; net: bigint; netUnit: bigint; tax: bigint };

function moveLineGross(
  amount: Money, prices: ReturnType<typeof allocateLinePrices>, lines: readonly PricedLine[],
  donorGross: readonly bigint[], recipientWeights: readonly bigint[], fullyDiscounted: readonly boolean[],
) {
  const deducted = allocate(amount, donorGross, donorGross);
  const added = allocate(amount, recipientWeights);
  const adjusted = prices.map((price, i) => {
    const total = price.total - deducted[i] + added[i];
    return { total, unit: total === price.total ? price.unit : roundedUnit(total, lines[i].quantity) };
  });
  const unitGross = (parts: typeof prices) => sum(parts.map(({ unit }, i) => unit * BigInt(lines[i].quantity)));
  if (unitGross(adjusted) === unitGross(prices)) return adjusted;

  const flexible = lines.map((line, i) => ({ line, i })).filter(({ line, i }) =>
    !fullyDiscounted[i] || adjusted[i].total % BigInt(line.quantity) !== 0n,
  );
  if (flexible.length === lines.length) return adjusted.map(({ total }, i) => ({ total, unit: prices[i].unit }));
  const flexibleGross = sum(flexible.map(({ i }) => adjusted[i].total));
  const flexiblePrices = allocateLinePrices({ ...amount, minor: flexibleGross }, flexible.map(({ line }) => line));
  for (const [index, { i }] of flexible.entries()) adjusted[i].unit = flexiblePrices[index].unit;
  return adjusted;
}

export function shopOrderLines(order: PlacedOrder, lines: readonly PricedLine[]) {
  const result = new Map<string, ShopLineMoney>();
  if (!isMarketOrder(order)) return result;
  const shop = orderShopMoney(order)!;
  const placed = lines.filter((line) => line.addedByEditId === null && line.addedByReturnId === null && line.quantity > 0);
  const weights = placed.map((line) => line.unitPriceMinor * BigInt(line.quantity));
  const gross = order.shopSubtotalMinor ?? shop.share(sum(weights));
  let prices = allocateLinePrices(money(gross, shop.code), placed);
  const grossParts = prices.map(({ total }) => total);
  const grossTotal = sum(grossParts);
  const discounts = placed.map((line) => line.discountMinor);
  const netWeights = weights.map((weight, i) => maxMinor(0n, weight - discounts[i]));
  const fullyDiscounted = discounts.map((discount, i) => discount > 0n && netWeights[i] === 0n);
  const discount = minMinor(order.shopDiscountMinor ?? shop.share(sum(discounts)), grossTotal);
  const undiscountedGross = grossParts.map((part, i) => discounts[i] === 0n ? part : 0n);
  const fullyDiscountedGross = grossParts.map((part, i) => fullyDiscounted[i] ? part : 0n);
  const shortfall = discount - (grossTotal - sum(undiscountedGross));
  const excess = sum(fullyDiscountedGross) - discount;
  if (shortfall > 0n && discounts.some((weight) => weight > 0n)) {
    prices = moveLineGross(money(shortfall, shop.code), prices, placed, undiscountedGross, discounts, fullyDiscounted);
  } else if (excess > 0n && netWeights.some((weight) => weight > 0n)) {
    prices = moveLineGross(money(excess, shop.code), prices, placed, fullyDiscountedGross, netWeights, fullyDiscounted);
  }
  const fullDiscounts = prices.map(({ total }, i) => fullyDiscounted[i] ? total : 0n);
  const partialWeights = discounts.map((weight, i) => fullyDiscounted[i] ? 0n : weight);
  const partialCaps = prices.map(({ total }, i) => partialWeights[i] > 0n ? total : 0n);
  const remaining = minMinor(maxMinor(0n, discount - sum(fullDiscounts)), sum(partialCaps));
  const partialDiscounts = allocate(money(remaining, shop.code), partialWeights, partialCaps);
  const lineTaxes = placed.map((line) => line.taxMinor);
  const lineTax = sum(lineTaxes);
  const tax = order.shopTaxMinor === null ? shop.share(lineTax)
    : shop.run([lineTax], order.taxMinor, order.shopTaxMinor)[0];
  const allocatedTaxes = allocate(money(tax, shop.code), lineTaxes);
  for (const [i, line] of placed.entries()) {
    const { unit, total } = prices[i];
    const discount = fullDiscounts[i] + partialDiscounts[i];
    const net = total - discount;
    const netUnit = fullyDiscounted[i] ? 0n : discount === 0n ? unit : roundedUnit(net, line.quantity);
    result.set(line.id, { unit, total, discount, net, netUnit, tax: allocatedTaxes[i] });
  }
  for (const line of lines) {
    if (result.has(line.id)) continue;
    const unit = shop.share(line.unitPriceMinor);
    const total = unit * BigInt(line.quantity);
    const discount = minMinor(total, shop.share(line.discountMinor));
    const net = total - discount;
    result.set(line.id, { unit, total, discount, net, netUnit: line.quantity > 0 ? roundedUnit(net, line.quantity) : unit, tax: shop.share(line.taxMinor) });
  }
  if (order.source === null && order.taxesIncluded) {
    for (const line of lines) {
      const price = result.get(line.id);
      if (!price || !price.tax || line.quantity <= 0) continue;
      const total = price.total + price.tax;
      const net = price.net + price.tax;
      result.set(line.id, { ...price, total, unit: roundedUnit(total, line.quantity), net, netUnit: roundedUnit(net, line.quantity) });
    }
  }
  return result;
}

function roundedUnit(total: bigint, quantity: number) {
  const q = BigInt(quantity);
  return (total + q / 2n) / q;
}

type FulfilledLine = { fulfillmentId: string; orderLineId: string; quantity: number };
type Fulfillment = { id: string; status: string };

export function shopFulfillmentMoney(
  prices: ReadonlyMap<string, ShopLineMoney>, lines: readonly PricedLine[], fulfillments: readonly Fulfillment[], filled: readonly FulfilledLine[],
) {
  const result = new Map<string, { unit: bigint; total: bigint }>();
  if (prices.size === 0) return result;
  const byFulfillment = new Map<string, FulfilledLine[]>();
  for (const line of filled) {
    const group = byFulfillment.get(line.fulfillmentId);
    if (group) group.push(line);
    else byFulfillment.set(line.fulfillmentId, [line]);
  }
  const ordered = new Map(lines.map((line) => [line.id, line]));
  const counts = new Map<string, bigint>();
  for (const fulfillment of fulfillments) {
    for (const part of byFulfillment.get(fulfillment.id) ?? []) {
      const price = prices.get(part.orderLineId);
      const line = ordered.get(part.orderLineId);
      if (!price || !line || line.quantity <= 0) continue;
      const live = fulfillment.status !== "cancelled" && fulfillment.status !== "failure" && fulfillment.status !== "error";
      const start = live ? (counts.get(line.id) ?? 0n) : 0n;
      const units = BigInt(part.quantity);
      const end = start + units;
      if (live) counts.set(line.id, end);
      const quantity = BigInt(line.quantity);
      const residual = price.total - price.unit * quantity;
      const grossAt = (count: bigint) => price.unit * count + residual * minMinor(count, quantity) / quantity;
      const total = grossAt(end) - grossAt(start);
      result.set(`${fulfillment.id}:${line.id}`, { unit: part.quantity > 0 ? roundedUnit(total, part.quantity) : price.unit, total });
    }
  }
  return result;
}

export type RefundMoneyPart = { subtotal: bigint; tax: bigint };
type RefundMoneyEntry = {
  key: string; live: boolean; amount: bigint; pending?: { amount: bigint; tax: bigint };
  lines: readonly (RefundMoneyPart & { key: string })[];
  duty?: RefundMoneyPart;
  shipping: RefundMoneyPart; adjustment: RefundMoneyPart;
  transactions: readonly { id: string; amountMinor: bigint; status: string }[];
};

export function shopRefundMoney(order: PlacedOrder, entries: readonly RefundMoneyEntry[]) {
  if (!isMarketOrder(order)) return null;
  const shop = orderShopMoney(order)!;
  const refundTax = (entry: RefundMoneyEntry) => sum([
    ...entry.lines.map((line) => line.tax), entry.shipping.tax, entry.adjustment.tax, entry.duty?.tax ?? 0n,
  ]);
  const live = entries.filter((entry) => entry.live);
  const settledAmounts = live.map((entry) => entry.amount - (entry.pending?.amount ?? 0n));
  const totals = shop.run(settledAmounts);
  const taxRun = (taxes: readonly bigint[]) =>
    order.shopTaxMinor === null ? shop.run(taxes) : shop.run(taxes, order.taxMinor, order.shopTaxMinor);
  const taxes = taxRun(live.map((entry) => refundTax(entry) - (entry.pending?.tax ?? 0n)));
  const transactions = new Map<string, bigint>();
  let index = 0;
  const refunds = new Map<string, ShopRefundAllocation>(entries.map((entry) => {
    const i = entry.live ? index++ : -1;
    const recordedTax = refundTax(entry);
    const pendingAmount = entry.pending?.amount ?? 0n;
    const pendingTax = entry.pending?.tax ?? 0n;
    const total = entry.live ? totals[i] + shop.share(pendingAmount) : shop.share(entry.amount);
    const tax = entry.live ? taxes[i] + taxRun([pendingTax])[0] : taxRun([recordedTax])[0];
    const ordered = [...entry.lines].sort((a, b) => a.key.localeCompare(b.key));
    const hasDuty = entry.duty !== undefined && (entry.duty.subtotal !== 0n || entry.duty.tax !== 0n);
    const parts = [...ordered, entry.shipping, entry.adjustment, ...(hasDuty ? [entry.duty!] : [])];
    const allocated = allocateRefundComponents(money(total, shop.code), parts, shop.share, tax);
    const allocateTenders = (tenders: RefundMoneyEntry["transactions"], amount: bigint, shopAmount: bigint) => {
      const shares = tenders.map((t) => t.amountMinor);
      if (sum(shares) !== amount) return;
      const converted = shop.run(shares, amount, shopAmount);
      for (const [j, t] of tenders.entries()) transactions.set(t.id, converted[j]);
    };
    if (entry.live) {
      allocateTenders(entry.transactions.filter((t) => t.status === "succeeded"), settledAmounts[i], totals[i]);
      if (entry.pending) allocateTenders(entry.transactions.filter((t) => t.status === "pending"), pendingAmount, total - totals[i]);
    } else {
      const hasPending = entry.transactions.some((t) => t.status === "pending");
      allocateTenders(entry.transactions.filter((t) => !hasPending || t.status === "pending"), entry.amount, total);
    }
    return [entry.key, {
      total, lines: new Map(ordered.map((line, i) => [line.key, allocated[i]])),
      shipping: allocated[ordered.length], adjustment: allocated[ordered.length + 1],
      duty: hasDuty ? allocated[ordered.length + 2] : { subtotal: 0n, tax: 0n },
    }] as const;
  }));
  return { refunds, transactions, total: sum(totals), tax: sum(taxes), presentmentTotal: sum(settledAmounts) };
}

export type ShopRefundAllocation = {
  total: bigint; lines: ReadonlyMap<string, RefundMoneyPart>; shipping: RefundMoneyPart; adjustment: RefundMoneyPart; duty: RefundMoneyPart;
};

export function shopPaymentMoney(
  order: OrderMoneyFields, transactions: readonly { id: string; kind: string; status: string; amountMinor: bigint }[],
) {
  if (!isMarketOrder(order)) return new Map<string, bigint>();
  const shop = orderShopMoney(order)!;
  const paid = transactions.filter((t) => t.status === "succeeded" && ["sale", "capture", "manual"].includes(t.kind));
  const amounts = shop.run(paid.map((t) => t.amountMinor));
  return new Map(paid.map((t, i) => [t.id, amounts[i]]));
}

/**
 * A market order's current subtotal, shipping and tax in shop money (Shopify's current* sets), next to its current total in shop money. A part that
 * has not changed keeps its stored shop figure, and the total too. A changed tax is converted alone at the order's frozen rate; a changed subtotal or
 * shipping is its share at the placed ratio (a part that is 0 in the order's currency is 0 either way). The rest of the total goes to the
 * subtotal, else the shipping, if that part changed, is not 0 in the order's currency and stays at least 0. The tax never takes it: converted
 * alone it is its own figure, as base's often is. Else no part takes it, and the parts are that rest (the total's own rounding) apart from the total.
 * `subtotalShop` is the subtotal's stored shop figure while it is unchanged, else null. Null: not a market order.
 */
export function shopCurrentParts(
  order: PlacedOrder & { shippingMinor: bigint; shopShippingMinor: bigint | null },
  current: { subtotal: bigint; subtotalShop: bigint | null; shipping: bigint; tax: bigint; total: bigint; other?: bigint },
) {
  if (!isMarketOrder(order)) return null;
  const shop = orderShopMoney(order)!;
  const kept = (now: bigint, placed: bigint, stored: bigint | null) => (now === placed && stored !== null ? stored : null);
  const total = kept(current.total, order.totalMinor, order.shopTotalMinor) ?? shop.share(current.total);
  const otherShop = current.other ? shop.share(current.other) : 0n;
  const parts = [
    { now: current.subtotal, stored: current.subtotalShop, changed: () => shop.share(current.subtotal) },
    { now: current.shipping, stored: kept(current.shipping, order.shippingMinor, order.shopShippingMinor), changed: () => shop.share(current.shipping) },
    { now: current.tax, stored: kept(current.tax, order.taxMinor, order.shopTaxMinor), changed: () => shop.atRate(current.tax) },
  ].map((p) => ({ ...p, shop: p.stored ?? p.changed() }));
  const rest = total - otherShop - sum((order.taxesIncluded ? parts.slice(0, 2) : parts).map((p) => p.shop));
  const taker = parts.slice(0, 2).find((p) => p.now !== 0n && p.stored === null && p.shop + rest >= 0n);
  if (taker) taker.shop += rest;
  return { subtotal: parts[0].shop, shipping: parts[1].shop, tax: parts[2].shop };
}
