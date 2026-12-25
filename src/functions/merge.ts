// Pure Shopify discount combination merger for Discount Functions (`cart.lines.discounts.generate.run`).
// Resolves function operations against baseline line prices, runs Shopify mutual combination selection
// across built-in codes, built-in automatic discounts, and function outputs, then delegates final
// pricing, allocation, shipping, tax, and gift-card settlement to `engine.wasm`.
import {
  priceCart,
  automaticKey,
  type Application,
  type CartPricing,
  type DiscountResult,
  type DiscountValue,
  type PriceContext,
  type PriceDiscount,
  type PriceLine,
} from "../cart/pricing.ts";
import type { FunctionDiscountClass } from "../db/schema.ts";
import {
  priceRequest,
  type DiscountClass,
  type EngineDiscount,
  type EngineDiscountResult,
  type EngineLine,
  type EngineRequest,
  type EngineResponse,
} from "../pricing/engine.ts";
import { minMinor, positiveMinor, subtractMinor, sumMinor } from "../money/money.ts";
import {
  decimalToMinor,
  numberToDecimalString,
  type DeliveryDiscountCandidate,
  type OrderDiscountCandidate,
  type ProductDiscountCandidate,
  type ValidatedDeliveryDiscountResult,
  type ValidatedRunResult,
} from "./output.ts";

export type FunctionDiscountMeta = {
  id: string;
  handle: string;
  title: string;
  discountClasses: readonly FunctionDiscountClass[];
  combinesWith: { product: boolean; order: boolean; shipping: boolean };
};

/** A valid output: a line discount function's (`output`), or a delivery discount function's (`delivery`) for the cart's delivery group `groupId`. */
export type ExecutedFunctionOutput =
  | { fn: FunctionDiscountMeta; output: ValidatedRunResult }
  | { fn: FunctionDiscountMeta; delivery: ValidatedDeliveryDiscountResult; groupId: string };

export type MergeLine = PriceLine & { gid: string };

type CombinesFlags = { product: boolean; order: boolean; shipping: boolean };

const ALL_COMBINES: CombinesFlags = { product: true, order: true, shipping: true };

function normalizeCombines(c?: { product?: boolean; order?: boolean; shipping?: boolean }): CombinesFlags {
  return {
    product: c?.product ?? false,
    order: c?.order ?? false,
    shipping: c?.shipping ?? false,
  };
}

function allowsClass(flags: CombinesFlags, cls: DiscountClass): boolean {
  switch (cls) {
    case "product": return flags.product;
    case "order": return flags.order;
    case "shipping": return flags.shipping;
  }
}

function mutuallyCombine(
  aClasses: readonly DiscountClass[],
  aCombines: CombinesFlags,
  bClasses: readonly DiscountClass[],
  bCombines: CombinesFlags,
): boolean {
  return (
    aClasses.every((cls) => allowsClass(bCombines, cls)) &&
    bClasses.every((cls) => allowsClass(aCombines, cls))
  );
}

function halfUp(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator / 2n) / denominator;
}

/** Largest pool whose compatible sets are all priced; bigger pools keep the greedy pick. */
const MAX_SET_SEARCH = 12;

const MAX_ENGINE_MINOR = 9_223_372_036_854_775_807n;

function percentageRatio(pct: number): { numerator: bigint; denominator: bigint } {
  const s = numberToDecimalString(pct);
  const dot = s.indexOf(".");
  const intPart = dot === -1 ? s : s.slice(0, dot);
  const fracPart = dot === -1 ? "" : s.slice(dot + 1);
  return {
    numerator: BigInt((intPart || "0") + fracPart),
    denominator: 100n * 10n ** BigInt(fracPart.length),
  };
}

function exactPercentage(base: bigint, pct: number): bigint {
  if (base <= 0n || pct <= 0) return 0n;
  const { numerator, denominator } = percentageRatio(pct);
  return halfUp(base * numerator, denominator);
}

function isExactBasisPoints(pct: number, basisPoints: number): boolean {
  const { numerator, denominator } = percentageRatio(pct);
  return numerator * 10_000n === BigInt(basisPoints) * denominator;
}

function allocateProportionally(weights: readonly bigint[], amount: bigint): bigint[] {
  const whole = weights.reduce((sum, w) => sum + w, 0n);
  if (whole <= 0n || amount <= 0n) return weights.map(() => 0n);
  let running = 0n;
  let allocated = 0n;
  return weights.map((w) => {
    running += w;
    const upto = (amount * running) / whole;
    const share = upto - allocated;
    allocated = upto;
    return share;
  });
}

function definitionOf(discount: PriceDiscount, currency: string): EngineDiscount | undefined {
  if ("definition" in discount) return discount.definition;
  const base = {
    id: `code:${discount.code.toLowerCase()}`,
    method: "code",
    code: discount.code.toUpperCase(),
    class: "order",
    combinesWith: ALL_COMBINES,
  } as const;
  if ("unavailable" in discount) {
    if (discount.unavailable === "DISCOUNT_NOT_FOUND") return undefined;
    return {
      ...base,
      kind: "percentage",
      basisPoints: 1000,
      ...(discount.unavailable === "DISCOUNT_CURRENTLY_INACTIVE"
        ? { active: false }
        : { usageLimit: 1, usedCount: 1 }),
    };
  }
  const { value, minimumMinor } = discount;
  if (value.kind === "percentage") {
    return { ...base, kind: "percentage", basisPoints: value.basisPoints, minimumSubtotalMinor: minimumMinor };
  }
  if (value.kind === "fixed_amount") {
    return {
      ...base,
      kind: "fixed_amount",
      amountMinor: value.amountMinor,
      currency: value.currency,
      minimumSubtotalMinor: minimumMinor,
    };
  }
  throw new RangeError(`A bare ${value.kind} value cannot be priced; pass the discount's definition (${currency})`);
}

function valueOf(result: EngineDiscountResult, currency: string): DiscountValue {
  switch (result.kind) {
    case "fixed_amount": return { kind: "fixed_amount", amountMinor: result.valueAmountMinor ?? 0n, currency };
    case "buy_x_get_y": return { kind: "buy_x_get_y", basisPoints: result.basisPoints ?? 0 };
    case "free_shipping": return { kind: "free_shipping" };
    default: return { kind: "percentage", basisPoints: result.basisPoints ?? 0 };
  }
}

function toEngineLine(line: MergeLine, extraTags?: readonly string[]): EngineLine {
  const collectionIds = extraTags && extraTags.length > 0
    ? [...(line.collectionIds ?? []), ...extraTags]
    : line.collectionIds
      ? [...line.collectionIds]
      : undefined;
  return {
    id: line.id,
    quantity: line.quantity,
    unitMinor: line.unitMinor,
    compareAtMinor: line.compareAtMinor,
    productId: line.productId,
    collectionIds,
    requiresShipping: line.requiresShipping,
    weightGrams: line.weightGrams,
    scheduled: line.scheduled,
    giftCard: line.giftCard,
    discountable: line.discountable,
  };
}

type SyntheticPlan =
  | { mode: "percentage_group"; lineIndices: number[]; basisPoints: number }
  | { mode: "fixed_group"; lineIndices: number[]; amountMinor: bigint }
  | { mode: "per_line_fixed"; entries: { lineIdx: number; amountMinor: bigint }[] }
  | { mode: "fractional_order_percentage"; lineIndices: number[]; pctValue: number };

type ResolvedFunctionCandidate = {
  fn: FunctionDiscountMeta;
  class: "product" | "order";
  title: string;
  kind: "percentage" | "fixed_amount";
  value: DiscountValue;
  saving: bigint;
  deltas: { lineIdx: number; amount: bigint }[];
  plan: SyntheticPlan;
};

type BaselineLine = EngineResponse["lines"][number];

function evaluateProductCandidate(
  fn: FunctionDiscountMeta,
  candidate: ProductDiscountCandidate,
  baselineLines: readonly BaselineLine[],
  gidToIndex: ReadonlyMap<string, number>,
  remaining: readonly bigint[],
  currency: string,
): ResolvedFunctionCandidate | null {
  const qtyByLine = new Map<number, number>();
  for (const target of candidate.targets) {
    const idx = gidToIndex.get(target.cartLine.id);
    if (idx === undefined) continue;
    const lineQty = baselineLines[idx].quantity;
    if (lineQty <= 0) continue;
    const requested = target.cartLine.quantity === null ? lineQty : Math.min(target.cartLine.quantity, lineQty);
    if (requested <= 0) continue;
    const prev = qtyByLine.get(idx) ?? 0;
    qtyByLine.set(idx, Math.min(lineQty, prev + requested));
  }
  const targets = [...qtyByLine.entries()]
    .sort(([a], [b]) => a - b)
    .map(([lineIdx, qty]) => ({
      lineIdx,
      qty,
      fullLine: qty === baselineLines[lineIdx].quantity,
    }));
  if (targets.length === 0) return null;

  const title = candidate.message || fn.title;

  if (candidate.value.kind === "percentage") {
    if (candidate.value.value <= 0) return null;
    const allFullLine = targets.every((t) => t.fullLine);
    const exactBps =
      candidate.value.basisPoints >= 1 &&
      isExactBasisPoints(candidate.value.value, candidate.value.basisPoints);
    const value: DiscountValue = { kind: "percentage", basisPoints: candidate.value.basisPoints };

    if (allFullLine && exactBps) {
      let base = 0n;
      let remainingSum = 0n;
      for (const t of targets) {
        base += baselineLines[t.lineIdx].subtotalMinor;
        remainingSum += remaining[t.lineIdx];
      }
      const wanted = halfUp(base * BigInt(candidate.value.basisPoints), 10_000n);
      const saving = wanted < remainingSum ? wanted : remainingSum;
      if (saving <= 0n) return null;
      const shares = allocateProportionally(targets.map((t) => remaining[t.lineIdx]), saving);
      const deltas = targets
        .map((t, i) => ({ lineIdx: t.lineIdx, amount: shares[i] }))
        .filter((d) => d.amount > 0n);
      return {
        fn,
        class: "product",
        title,
        kind: "percentage",
        value,
        saving,
        deltas,
        plan: {
          mode: "percentage_group",
          lineIndices: targets.map((t) => t.lineIdx),
          basisPoints: candidate.value.basisPoints,
        },
      };
    }

    const deltas: { lineIdx: number; amount: bigint }[] = [];
    const entries: { lineIdx: number; amountMinor: bigint }[] = [];
    let saving = 0n;
    for (const t of targets) {
      const targetBase = BigInt(t.qty) * baselineLines[t.lineIdx].unitMinor;
      const rawWanted = exactPercentage(targetBase, candidate.value.value);
      const cappedWanted = rawWanted < targetBase ? rawWanted : targetBase;
      const rem = remaining[t.lineIdx];
      const share = cappedWanted < rem ? cappedWanted : rem;
      if (share > 0n) {
        saving += share;
        deltas.push({ lineIdx: t.lineIdx, amount: share });
        entries.push({ lineIdx: t.lineIdx, amountMinor: cappedWanted });
      }
    }
    if (saving <= 0n) return null;
    return {
      fn,
      class: "product",
      title,
      kind: "percentage",
      value,
      saving,
      deltas,
      plan: { mode: "per_line_fixed", entries },
    };
  }

  // Fixed amount product discount
  const amountMinor = decimalToMinor(candidate.value.amount, currency);
  if (amountMinor <= 0n) return null;
  const value: DiscountValue = { kind: "fixed_amount", amountMinor, currency };

  if (candidate.value.appliesToEachItem) {
    const deltas: { lineIdx: number; amount: bigint }[] = [];
    const entries: { lineIdx: number; amountMinor: bigint }[] = [];
    let saving = 0n;
    for (const t of targets) {
      const unitMinor = baselineLines[t.lineIdx].unitMinor;
      const perUnit = amountMinor < unitMinor ? amountMinor : unitMinor;
      const lineCap = perUnit * BigInt(t.qty);
      const rem = remaining[t.lineIdx];
      const share = lineCap < rem ? lineCap : rem;
      if (share > 0n) {
        saving += share;
        deltas.push({ lineIdx: t.lineIdx, amount: share });
        entries.push({ lineIdx: t.lineIdx, amountMinor: lineCap });
      }
    }
    if (saving <= 0n) return null;
    return {
      fn,
      class: "product",
      title,
      kind: "fixed_amount",
      value,
      saving,
      deltas,
      plan: { mode: "per_line_fixed", entries },
    };
  }

  // appliesToEachItem: false — spread fixed amount across targeted lines
  const allFullLine = targets.every((t) => t.fullLine);
  if (allFullLine) {
    let remainingSum = 0n;
    for (const t of targets) remainingSum += remaining[t.lineIdx];
    const saving = amountMinor < remainingSum ? amountMinor : remainingSum;
    if (saving <= 0n) return null;
    const shares = allocateProportionally(targets.map((t) => remaining[t.lineIdx]), saving);
    const deltas = targets
      .map((t, i) => ({ lineIdx: t.lineIdx, amount: shares[i] }))
      .filter((d) => d.amount > 0n);
    return {
      fn,
      class: "product",
      title,
      kind: "fixed_amount",
      value,
      saving,
      deltas,
      plan: {
        mode: "fixed_group",
        lineIndices: targets.map((t) => t.lineIdx),
        amountMinor: amountMinor > MAX_ENGINE_MINOR ? MAX_ENGINE_MINOR : amountMinor,
      },
    };
  }

  // Partial quantity with appliesToEachItem: false
  const caps = targets.map((t) => {
    const targetMax = BigInt(t.qty) * baselineLines[t.lineIdx].unitMinor;
    const rem = remaining[t.lineIdx];
    return targetMax < rem ? targetMax : rem;
  });
  const totalCap = caps.reduce((sum, c) => sum + c, 0n);
  const saving = amountMinor < totalCap ? amountMinor : totalCap;
  if (saving <= 0n) return null;
  const shares = allocateProportionally(caps, saving);
  const deltas: { lineIdx: number; amount: bigint }[] = [];
  const entries: { lineIdx: number; amountMinor: bigint }[] = [];
  for (let i = 0; i < targets.length; i++) {
    if (shares[i] > 0n) {
      deltas.push({ lineIdx: targets[i].lineIdx, amount: shares[i] });
      const targetMax = BigInt(targets[i].qty) * baselineLines[targets[i].lineIdx].unitMinor;
      const entryAmount = targets.length === 1
        ? (amountMinor < targetMax ? amountMinor : targetMax)
        : shares[i];
      entries.push({ lineIdx: targets[i].lineIdx, amountMinor: entryAmount });
    }
  }
  return {
    fn,
    class: "product",
    title,
    kind: "fixed_amount",
    value,
    saving,
    deltas,
    plan: { mode: "per_line_fixed", entries },
  };
}

function evaluateOrderCandidate(
  fn: FunctionDiscountMeta,
  candidate: OrderDiscountCandidate,
  lines: readonly MergeLine[],
  orderBase: readonly bigint[],
  orderRemaining: readonly bigint[],
  currency: string,
): ResolvedFunctionCandidate | null {
  for (const cond of candidate.conditions) {
    const minMinor = decimalToMinor(cond.orderMinimumSubtotal.minimumAmount, currency);
    const excluded = new Set(cond.orderMinimumSubtotal.excludedCartLineIds);
    let condSubtotal = 0n;
    for (let i = 0; i < lines.length; i++) {
      if (!excluded.has(lines[i].gid) && !lines[i].giftCard && lines[i].discountable !== false) condSubtotal += orderBase[i];
    }
    if (condSubtotal < minMinor) return null;
  }

  const included = new Set<number>();
  for (const target of candidate.targets) {
    const excluded = new Set(target.orderSubtotal.excludedCartLineIds);
    for (let i = 0; i < lines.length; i++) {
      if (!excluded.has(lines[i].gid) && !lines[i].giftCard && lines[i].discountable !== false) included.add(i);
    }
  }
  const eligible = [...included].sort((a, b) => a - b);
  if (eligible.length === 0) return null;

  let eligibleBase = 0n;
  let eligibleRemaining = 0n;
  for (const idx of eligible) {
    eligibleBase += orderBase[idx];
    eligibleRemaining += orderRemaining[idx];
  }
  if (eligibleRemaining <= 0n) return null;

  const title = candidate.message || fn.title;

  if (candidate.value.kind === "percentage") {
    if (candidate.value.value <= 0) return null;
    const wanted = exactPercentage(eligibleBase, candidate.value.value);
    const saving = wanted < eligibleRemaining ? wanted : eligibleRemaining;
    if (saving <= 0n) return null;
    const shares = allocateProportionally(eligible.map((i) => orderRemaining[i]), saving);
    const deltas = eligible
      .map((lineIdx, i) => ({ lineIdx, amount: shares[i] }))
      .filter((d) => d.amount > 0n);
    const exactBps =
      candidate.value.basisPoints >= 1 &&
      isExactBasisPoints(candidate.value.value, candidate.value.basisPoints);
    const plan: SyntheticPlan = exactBps
      ? { mode: "percentage_group", lineIndices: eligible, basisPoints: candidate.value.basisPoints }
      : { mode: "fractional_order_percentage", lineIndices: eligible, pctValue: candidate.value.value };
    return {
      fn,
      class: "order",
      title,
      kind: "percentage",
      value: { kind: "percentage", basisPoints: candidate.value.basisPoints },
      saving,
      deltas,
      plan,
    };
  }

  const amountMinor = decimalToMinor(candidate.value.amount, currency);
  if (amountMinor <= 0n) return null;
  const saving = amountMinor < eligibleRemaining ? amountMinor : eligibleRemaining;
  if (saving <= 0n) return null;
  const shares = allocateProportionally(eligible.map((i) => orderRemaining[i]), saving);
  const deltas = eligible
    .map((lineIdx, i) => ({ lineIdx, amount: shares[i] }))
    .filter((d) => d.amount > 0n);
  return {
    fn,
    class: "order",
    title,
    kind: "fixed_amount",
    value: { kind: "fixed_amount", amountMinor, currency },
    saving,
    deltas,
    plan: { mode: "fixed_group", lineIndices: eligible, amountMinor: amountMinor > MAX_ENGINE_MINOR ? MAX_ENGINE_MINOR : amountMinor },
  };
}

function applyDeltas(remaining: bigint[], deltas: readonly { lineIdx: number; amount: bigint }[]): void {
  for (const d of deltas) {
    remaining[d.lineIdx] -= d.amount;
  }
}

type EvaluatedFunction = {
  fn: FunctionDiscountMeta;
  fnIndex: number;
  productCandidates: ResolvedFunctionCandidate[];
  orderCandidates: ResolvedFunctionCandidate[];
  activeClasses: ("product" | "order")[];
  potential: bigint;
};

function evaluateFunctionOutput(
  exec: Extract<ExecutedFunctionOutput, { output: ValidatedRunResult }>,
  fnIndex: number,
  lines: readonly MergeLine[],
  baselineLines: readonly BaselineLine[],
  gidToIndex: ReadonlyMap<string, number>,
  currency: string,
): EvaluatedFunction | null {
  const remaining = baselineLines.map((l) => l.subtotalMinor);
  // A gift card or non-discountable line is never a target, so a candidate that names only ineligible lines is refused here
  // and the next candidate is weighed, and an ineligible line takes no share of a spread amount.
  const targetable = new Map([...gidToIndex].filter(([, idx]) => !lines[idx].giftCard && lines[idx].discountable !== false));
  const productCandidates: ResolvedFunctionCandidate[] = [];
  const orderCandidates: ResolvedFunctionCandidate[] = [];
  let productSaving = 0n;
  let orderSaving = 0n;

  // Evaluate all product operations first (product discounts always precede order discounts).
  for (const op of exec.output.operations) {
    if (op.kind !== "productDiscountsAdd") continue;
    if (op.selectionStrategy === "FIRST") {
      for (const candidate of op.candidates) {
        const res = evaluateProductCandidate(exec.fn, candidate, baselineLines, targetable, remaining, currency);
        if (res) {
          applyDeltas(remaining, res.deltas);
          productCandidates.push(res);
          productSaving += res.saving;
          break;
        }
      }
    } else if (op.selectionStrategy === "MAXIMUM") {
      let best: ResolvedFunctionCandidate | null = null;
      for (const candidate of op.candidates) {
        const res = evaluateProductCandidate(exec.fn, candidate, baselineLines, targetable, remaining, currency);
        if (res && (best === null || res.saving > best.saving)) {
          best = res;
        }
      }
      if (best) {
        applyDeltas(remaining, best.deltas);
        productCandidates.push(best);
        productSaving += best.saving;
      }
    } else {
      // ALL
      for (const candidate of op.candidates) {
        const res = evaluateProductCandidate(exec.fn, candidate, baselineLines, targetable, remaining, currency);
        if (res) {
          applyDeltas(remaining, res.deltas);
          productCandidates.push(res);
          productSaving += res.saving;
        }
      }
    }
  }

  // Snapshot post-this-function-product-discount remaining subtotals for order operations.
  const orderBase = [...remaining];
  const orderRemaining = [...remaining];

  for (const op of exec.output.operations) {
    if (op.kind !== "orderDiscountsAdd") continue;
    if (op.selectionStrategy === "FIRST") {
      for (const candidate of op.candidates) {
        const res = evaluateOrderCandidate(exec.fn, candidate, lines, orderBase, orderRemaining, currency);
        if (res) {
          applyDeltas(orderRemaining, res.deltas);
          orderCandidates.push(res);
          orderSaving += res.saving;
          break;
        }
      }
    } else {
      // MAXIMUM
      let best: ResolvedFunctionCandidate | null = null;
      for (const candidate of op.candidates) {
        const res = evaluateOrderCandidate(exec.fn, candidate, lines, orderBase, orderRemaining, currency);
        if (res && (best === null || res.saving > best.saving)) {
          best = res;
        }
      }
      if (best) {
        applyDeltas(orderRemaining, best.deltas);
        orderCandidates.push(best);
        orderSaving += best.saving;
      }
    }
  }

  const potential = productSaving + orderSaving;
  if (potential <= 0n) return null;

  const activeClasses: ("product" | "order")[] = [];
  if (productSaving > 0n) activeClasses.push("product");
  if (orderSaving > 0n) activeClasses.push("order");

  return {
    fn: exec.fn,
    fnIndex,
    productCandidates,
    orderCandidates,
    activeClasses,
    potential,
  };
}

type ShippingOptionPrice = EngineResponse["shipping"]["options"][number];

type ShippingCandidate = {
  title: string;
  kind: "percentage" | "fixed_amount";
  value: DiscountValue;
  /** Delivery option id -> what this candidate takes off its rate, never more than the rate. */
  reductions: Map<string, bigint>;
};

type EvaluatedShipping = {
  fn: FunctionDiscountMeta;
  candidates: ShippingCandidate[];
  /** What the function's chosen candidates take off each option together, never more than the rate. */
  reductions: Map<string, bigint>;
  potential: bigint;
};

const largestReduction = (reductions: ReadonlyMap<string, bigint>) =>
  [...reductions.values()].reduce((best, r) => (r > best ? r : best), 0n);

/** Adds `extra` to `into` per option, each option capped at its rate. Returns what was added. */
function addReductions(into: Map<string, bigint>, extra: ReadonlyMap<string, bigint>, cost: ReadonlyMap<string, bigint>): Map<string, bigint> {
  const added = new Map<string, bigint>();
  for (const [id, r] of extra) {
    const taken = into.get(id) ?? 0n;
    const add = minMinor(r, positiveMinor(subtractMinor(cost.get(id) ?? 0n, taken)));
    if (add <= 0n) continue;
    into.set(id, sumMinor([taken, add]));
    added.set(id, add);
  }
  return added;
}

/**
 * Resolves a delivery discount function's candidates against the cart's priced delivery options (before any discount): a
 * `deliveryOption` target names one option by handle, a `deliveryGroup` target every option of the cart's group. FIRST keeps the
 * first candidate that takes something off, MAXIMUM the one that takes the most off one option, ALL every one.
 */
function evaluateShippingOutput(
  exec: Extract<ExecutedFunctionOutput, { delivery: ValidatedDeliveryDiscountResult }>,
  options: readonly ShippingOptionPrice[],
  currency: string,
): EvaluatedShipping | null {
  const cost = new Map(options.map((o) => [o.id, o.amountMinor] as const));
  const resolve = (candidate: DeliveryDiscountCandidate): ShippingCandidate | null => {
    const ids = new Set<string>();
    for (const target of candidate.targets) {
      if ("deliveryOption" in target) {
        if (cost.has(target.deliveryOption.handle)) ids.add(target.deliveryOption.handle);
      } else if (target.deliveryGroup.id === exec.groupId) {
        for (const o of options) ids.add(o.id);
      }
    }
    let fixed = 0n;
    if (candidate.value.kind === "fixedAmount") {
      try {
        fixed = decimalToMinor(candidate.value.amount, currency);
      } catch {
        return null;
      }
    }
    const reductions = new Map<string, bigint>();
    for (const id of ids) {
      const rate = cost.get(id)!;
      const off = candidate.value.kind === "percentage" ? exactPercentage(rate, candidate.value.value) : fixed;
      const r = minMinor(rate, off);
      if (r > 0n) reductions.set(id, r);
    }
    if (reductions.size === 0) return null;
    const value: DiscountValue = candidate.value.kind === "percentage"
      ? { kind: "percentage", basisPoints: candidate.value.basisPoints }
      : { kind: "fixed_amount", amountMinor: fixed, currency };
    return {
      title: candidate.message ?? exec.fn.title,
      kind: candidate.value.kind === "percentage" ? "percentage" : "fixed_amount",
      value,
      reductions,
    };
  };

  const chosen: ShippingCandidate[] = [];
  for (const op of exec.delivery.operations) {
    const resolved = op.candidates.map(resolve).filter((c): c is ShippingCandidate => c !== null);
    if (op.selectionStrategy === "ALL") chosen.push(...resolved);
    else if (op.selectionStrategy === "FIRST" && resolved.length) chosen.push(resolved[0]);
    else if (resolved.length) {
      chosen.push(resolved.reduce((best, c) => (largestReduction(c.reductions) > largestReduction(best.reductions) ? c : best)));
    }
  }
  const reductions = new Map<string, bigint>();
  for (const candidate of chosen) addReductions(reductions, candidate.reductions, cost);
  if (reductions.size === 0) return null;
  return { fn: exec.fn, candidates: chosen, reductions, potential: largestReduction(reductions) };
}

/** The shop's shipping with each option's rate lowered by its reduction (never below zero); the engine then prices the lowered rates. */
function reducedShipping(shipping: EngineRequest["shipping"], reductions: ReadonlyMap<string, bigint>): EngineRequest["shipping"] {
  if (!shipping || reductions.size === 0) return shipping;
  const lower = <R extends { id: string; amountMinor: bigint }>(rate: R): R => {
    const r = reductions.get(rate.id);
    return r ? { ...rate, amountMinor: positiveMinor(subtractMinor(rate.amountMinor, r)) } : rate;
  };
  const noZones = !shipping.zones?.length;
  const standard = reductions.get("standard");
  return {
    ...shipping,
    ...(shipping.zones ? { zones: shipping.zones.map((z) => ({ ...z, rates: z.rates.map(lower) })) } : {}),
    ...(shipping.pickup ? { pickup: shipping.pickup.map(lower) } : {}),
    ...(noZones && standard && shipping.fallbackFlatMinor !== undefined
      ? { fallbackFlatMinor: positiveMinor(subtractMinor(shipping.fallbackFlatMinor, standard)) }
      : {}),
  };
}

type BuiltinEntry = {
  slot: "code" | "automatic";
  orderIndex: number;
  requestedCode: string | null;
  def: EngineDiscount | undefined;
  standalone: EngineDiscountResult;
  eligible: boolean;
  potential: bigint;
  combinesWith: CombinesFlags;
  classes: DiscountClass[];
  chosen: boolean;
};

type PoolCandidate =
  | { kind: "builtin"; orderIndex: number; potential: bigint; classes: DiscountClass[]; combinesWith: CombinesFlags; entry: BuiltinEntry }
  | { kind: "function"; orderIndex: number; potential: bigint; classes: DiscountClass[]; combinesWith: CombinesFlags; evaluated: EvaluatedFunction }
  | { kind: "shipping"; orderIndex: number; potential: bigint; classes: DiscountClass[]; combinesWith: CombinesFlags; evaluated: EvaluatedShipping };

/**
 * Prices a cart combining built-in discount codes/automatic discounts with validated Shopify
 * Discount Function outputs under Shopify's mutual `combinesWith` rules, using `engine.wasm`
 * for final allocation, shipping, tax, and gift cards.
 */
export function priceCartWithFunctions(
  lines: readonly MergeLine[],
  discounts: readonly PriceDiscount[],
  currency: string,
  context: PriceContext,
  functionOutputs: readonly ExecutedFunctionOutput[],
): CartPricing {
  if (functionOutputs.length === 0) {
    return priceCart(lines, discounts, currency, context);
  }

  const now = Math.floor((context.now ?? new Date()).getTime() / 1000);
  const baseEngineLines = lines.map((line) => toEngineLine(line));

  // Baseline priceRequest (no discounts) for post-scheduled-sale line prices and baseline shipping.
  const baseline = priceRequest({
    currency,
    now,
    lines: baseEngineLines,
    codes: [],
    discounts: [],
    customer: context.customer,
    destination: context.destination,
    shipping: context.shipping,
    tax: context.tax,
    giftCards: context.giftCards,
  });

  const cheapestBefore = baseline.shipping.required && baseline.shipping.options.length > 0
    ? baseline.shipping.options.reduce(
        (min, opt) => (opt.amountMinor < min ? opt.amountMinor : min),
        baseline.shipping.options[0].amountMinor,
      )
    : 0n;

  // Build built-in discount list (deduped codes in entry order, then automatic) and judge each standalone.
  const codeDefinitions = discounts.flatMap((d) => definitionOf(d, currency) ?? []);
  const allBuiltinDefs: EngineDiscount[] = [...codeDefinitions, ...(context.automatic ?? [])];

  const builtinEntries: BuiltinEntry[] = [];
  const seenCodes = new Set<string>();
  let nextOrderIndex = 0;

  for (const discount of discounts) {
    const lower = discount.code.toLowerCase();
    if (seenCodes.has(lower)) continue;
    seenCodes.add(lower);
    const def = allBuiltinDefs.find(
      (d) => d.method === "code" && d.code != null && d.code.toLowerCase() === lower,
    );
    const standaloneResp = priceRequest({
      currency,
      now,
      lines: baseEngineLines,
      codes: [discount.code],
      discounts: def ? [def] : [],
      customer: context.customer,
      destination: context.destination,
      shipping: context.shipping,
    });
    const standalone = standaloneResp.discounts[0];
    const eligible = Boolean(def && standalone?.applicable);
    const potential = !eligible || !def
      ? 0n
      : def.kind === "free_shipping"
        ? (def.maxShippingMinor != null && def.maxShippingMinor < cheapestBefore
            ? def.maxShippingMinor
            : cheapestBefore)
        : standalone.amountMinor;
    builtinEntries.push({
      slot: "code",
      orderIndex: nextOrderIndex++,
      requestedCode: discount.code,
      def,
      standalone,
      eligible,
      potential,
      combinesWith: normalizeCombines(def?.combinesWith),
      classes: def ? [def.class] : [],
      chosen: false,
    });
  }

  for (const def of allBuiltinDefs) {
    if (def.method !== "automatic") continue;
    const standaloneResp = priceRequest({
      currency,
      now,
      lines: baseEngineLines,
      codes: [],
      discounts: [def],
      customer: context.customer,
      destination: context.destination,
      shipping: context.shipping,
    });
    const standalone = standaloneResp.discounts[0];
    const eligible = Boolean(standalone?.applicable);
    const potential = !eligible
      ? 0n
      : def.kind === "free_shipping"
        ? (def.maxShippingMinor != null && def.maxShippingMinor < cheapestBefore
            ? def.maxShippingMinor
            : cheapestBefore)
        : standalone.amountMinor;
    builtinEntries.push({
      slot: "automatic",
      orderIndex: nextOrderIndex++,
      requestedCode: null,
      def,
      standalone,
      eligible,
      potential,
      combinesWith: normalizeCombines(def.combinesWith),
      classes: [def.class],
      chosen: false,
    });
  }

  // Evaluate each function output against baseline lines.
  const gidToIndex = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    gidToIndex.set(lines[i].gid, i);
  }

  const evaluatedFunctions: { orderIndex: number; evaluated: EvaluatedFunction }[] = [];
  const evaluatedShipping: { orderIndex: number; evaluated: EvaluatedShipping }[] = [];
  for (let i = 0; i < functionOutputs.length; i++) {
    const executed = functionOutputs[i];
    if ("delivery" in executed) {
      const shipped = baseline.shipping.required ? evaluateShippingOutput(executed, baseline.shipping.options, currency) : null;
      if (shipped) evaluatedShipping.push({ orderIndex: nextOrderIndex++, evaluated: shipped });
      continue;
    }
    const evaluated = evaluateFunctionOutput(
      executed,
      i,
      lines,
      baseline.lines,
      gidToIndex,
      currency,
    );
    if (evaluated) {
      evaluatedFunctions.push({ orderIndex: nextOrderIndex++, evaluated });
    }
  }

  // Mutual combination selection (best potential first, tie-break codes, automatic, functions).
  const pool: PoolCandidate[] = [];
  for (const entry of builtinEntries) {
    if (entry.eligible) {
      pool.push({
        kind: "builtin",
        orderIndex: entry.orderIndex,
        potential: entry.potential,
        classes: entry.classes,
        combinesWith: entry.combinesWith,
        entry,
      });
    }
  }
  for (const { orderIndex, evaluated } of evaluatedFunctions) {
    pool.push({
      kind: "function",
      orderIndex,
      potential: evaluated.potential,
      classes: evaluated.activeClasses,
      combinesWith: evaluated.fn.combinesWith,
      evaluated,
    });
  }
  for (const { orderIndex, evaluated } of evaluatedShipping) {
    pool.push({ kind: "shipping", orderIndex, potential: evaluated.potential, classes: ["shipping"], combinesWith: evaluated.fn.combinesWith, evaluated });
  }

  pool.sort((a, b) => {
    if (a.potential !== b.potential) return a.potential > b.potential ? -1 : 1;
    return a.orderIndex - b.orderIndex;
  });

  const build = (chosenPool: PoolCandidate[]) => {
  for (const entry of builtinEntries) {
    entry.chosen = chosenPool.some((c) => c.kind === "builtin" && c.entry === entry);
  }

  const chosenFunctions = chosenPool
    .filter((c): c is Extract<PoolCandidate, { kind: "function" }> => c.kind === "function")
    .sort((a, b) => a.orderIndex - b.orderIndex)
    .map((c) => c.evaluated);

  // Build synthetic EngineDiscounts and run final priceRequest on engine.wasm.
  const chosenBuiltinCodes = builtinEntries.filter((e) => e.slot === "code" && e.chosen && e.def);
  const chosenBuiltinAutos = builtinEntries.filter((e) => e.slot === "automatic" && e.chosen && e.def);

  const existingIds = new Set<string>();
  for (const e of chosenBuiltinCodes) existingIds.add(e.def!.id);
  for (const e of chosenBuiltinAutos) existingIds.add(e.def!.id);

  let syntheticPrefix = "__fn:";
  while ([...existingIds].some((id) => id.startsWith(syntheticPrefix))) {
    syntheticPrefix = `_${syntheticPrefix}`;
  }

  const lineExtraTags: string[][] = lines.map(() => []);
  const addTagToLines = (tag: string, lineIndices: readonly number[]) => {
    for (const idx of lineIndices) {
      lineExtraTags[idx].push(tag);
    }
  };

  type SyntheticGroup = {
    candidate: ResolvedFunctionCandidate;
    syntheticDiscountIndices: number[]; // indices into syntheticDiscounts
  };

  const syntheticGroups: SyntheticGroup[] = [];
  const syntheticDiscounts: EngineDiscount[] = [];
  let syntheticSeq = 0;

  const pushSynthetic = (
    group: SyntheticGroup,
    cls: "product" | "order",
    title: string,
    lineIndices: readonly number[],
    spec:
      | { kind: "percentage"; basisPoints: number }
      | { kind: "fixed_amount"; amountMinor: bigint },
  ) => {
    const seq = syntheticSeq++;
    const tag = `${syntheticPrefix}tag:${seq}`;
    const id = `${syntheticPrefix}id:${seq}`;
    addTagToLines(tag, lineIndices);
    const engineDiscount: EngineDiscount = spec.kind === "percentage"
      ? {
          id,
          title,
          method: "automatic",
          kind: "percentage",
          class: cls,
          combinesWith: ALL_COMBINES,
          basisPoints: spec.basisPoints,
          appliesTo: "collections",
          collectionIds: [tag],
          active: true,
        }
      : {
          id,
          title,
          method: "automatic",
          kind: "fixed_amount",
          class: cls,
          combinesWith: ALL_COMBINES,
          amountMinor: spec.amountMinor,
          currency,
          appliesTo: "collections",
          collectionIds: [tag],
          active: true,
        };
    const idx = syntheticDiscounts.length;
    syntheticDiscounts.push(engineDiscount);
    group.syntheticDiscountIndices.push(idx);
  };

  // Emit all product-class synthetic discounts first.
  for (const evaluated of chosenFunctions) {
    for (const candidate of evaluated.productCandidates) {
      const group: SyntheticGroup = { candidate, syntheticDiscountIndices: [] };
      const plan = candidate.plan;
      if (plan.mode === "percentage_group") {
        pushSynthetic(group, "product", candidate.title, plan.lineIndices, {
          kind: "percentage",
          basisPoints: plan.basisPoints,
        });
      } else if (plan.mode === "fixed_group") {
        pushSynthetic(group, "product", candidate.title, plan.lineIndices, {
          kind: "fixed_amount",
          amountMinor: plan.amountMinor,
        });
      } else if (plan.mode === "per_line_fixed") {
        for (const entry of plan.entries) {
          if (entry.amountMinor > 0n) {
            pushSynthetic(group, "product", candidate.title, [entry.lineIdx], {
              kind: "fixed_amount",
              amountMinor: entry.amountMinor,
            });
          }
        }
      }
      if (group.syntheticDiscountIndices.length > 0) {
        syntheticGroups.push(group);
      }
    }
  }

  // If any chosen order candidate uses a fractional-bps percentage, compute exact post-product totals first.
  const hasFractionalOrderPct = chosenFunctions.some((f) =>
    f.orderCandidates.some((c) => c.plan.mode === "fractional_order_percentage"),
  );
  let postProductTotals: bigint[] | null = null;
  if (hasFractionalOrderPct) {
    const productOnlyLines = lines.map((line, i) => toEngineLine(line, lineExtraTags[i]));
    const productBuiltins = [
      ...chosenBuiltinCodes.filter((e) => e.def!.class === "product"),
      ...chosenBuiltinAutos.filter((e) => e.def!.class === "product"),
    ];
    const productCodes = chosenBuiltinCodes
      .filter((e) => e.def!.class === "product")
      .map((e) => e.requestedCode!);
    const productOnlyResp = priceRequest({
      currency,
      now,
      lines: productOnlyLines,
      codes: productCodes,
      discounts: [
        ...productBuiltins.map((e) => ({ ...e.def!, combinesWith: ALL_COMBINES })),
        ...syntheticDiscounts,
      ],
      customer: context.customer,
      destination: context.destination,
    });
    postProductTotals = productOnlyResp.lines.map((l) => l.totalMinor);
  }

  // Emit all order-class synthetic discounts second.
  for (const evaluated of chosenFunctions) {
    for (const candidate of evaluated.orderCandidates) {
      const group: SyntheticGroup = { candidate, syntheticDiscountIndices: [] };
      const plan = candidate.plan;
      if (plan.mode === "percentage_group") {
        pushSynthetic(group, "order", candidate.title, plan.lineIndices, {
          kind: "percentage",
          basisPoints: plan.basisPoints,
        });
      } else if (plan.mode === "fixed_group") {
        pushSynthetic(group, "order", candidate.title, plan.lineIndices, {
          kind: "fixed_amount",
          amountMinor: plan.amountMinor,
        });
      } else if (plan.mode === "fractional_order_percentage") {
        const totals = postProductTotals ?? baseline.lines.map((l) => l.subtotalMinor);
        let base = 0n;
        for (const idx of plan.lineIndices) base += totals[idx];
        const amountMinor = exactPercentage(base, plan.pctValue);
        if (amountMinor > 0n) {
          pushSynthetic(group, "order", candidate.title, plan.lineIndices, {
            kind: "fixed_amount",
            amountMinor,
          });
        }
      }
      if (group.syntheticDiscountIndices.length > 0) {
        syntheticGroups.push(group);
      }
    }
  }

  // Chosen delivery discount functions lower the rates the engine prices; each option's list price is put back on the answer below.
  const optionCost = new Map(baseline.shipping.options.map((o) => [o.id, o.amountMinor] as const));
  const shippingReductions = new Map<string, bigint>();
  const shippingShares = chosenPool
    .filter((c): c is Extract<PoolCandidate, { kind: "shipping" }> => c.kind === "shipping")
    .sort((a, b) => a.orderIndex - b.orderIndex)
    .map((c) => ({ evaluated: c.evaluated, share: addReductions(shippingReductions, c.evaluated.reductions, optionCost) }));

  const finalLines = lines.map((line, i) => toEngineLine(line, lineExtraTags[i]));
  const finalRequest: EngineRequest = {
    currency,
    now,
    lines: finalLines,
    codes: chosenBuiltinCodes.map((e) => e.requestedCode!),
    discounts: [
      ...chosenBuiltinCodes.map((e) => ({ ...e.def!, combinesWith: ALL_COMBINES })),
      ...chosenBuiltinAutos.map((e) => ({ ...e.def!, combinesWith: ALL_COMBINES })),
      ...syntheticDiscounts,
    ],
    customer: context.customer,
    destination: context.destination,
    shipping: reducedShipping(context.shipping, shippingReductions),
    tax: context.tax,
    giftCards: context.giftCards,
  };

  const priced = priceRequest(finalRequest);
  // An option the engine priced free (a free-over threshold) took no reduction; every other lowered option shows its full rate again,
  // and what was taken off the selected one is shipping discount.
  const reducedBy = (o: ShippingOptionPrice) => (o.free ? 0n : shippingReductions.get(o.id) ?? 0n);
  const selectedOption = priced.shipping.options.find((o) => o.id === priced.shipping.selectedId);
  const response: EngineResponse = shippingReductions.size === 0 ? priced : {
    ...priced,
    shippingDiscountMinor: sumMinor([priced.shippingDiscountMinor, selectedOption ? reducedBy(selectedOption) : 0n]),
    shipping: {
      ...priced.shipping,
      options: priced.shipping.options.map((o) => (reducedBy(o) > 0n ? { ...o, amountMinor: sumMinor([o.amountMinor, reducedBy(o)]) } : o)),
    },
  };

  // Consolidate synthetic function results and restore rejected built-ins in order.
  const finalBuiltinResult = new Map<BuiltinEntry, EngineDiscountResult>();
  let respCursor = 0;
  for (const entry of chosenBuiltinCodes) {
    finalBuiltinResult.set(entry, response.discounts[respCursor++]);
  }
  for (const entry of chosenBuiltinAutos) {
    finalBuiltinResult.set(entry, response.discounts[respCursor++]);
  }
  const syntheticResultsOffset = respCursor;

  const idToKey = new Map<string, string>();
  const applications: Application[] = [];

  for (const entry of builtinEntries) {
    const key = entry.slot === "automatic" ? automaticKey(entry.def!.id) : entry.requestedCode!;
    if (entry.chosen) {
      const d = finalBuiltinResult.get(entry)!;
      if (d.id) idToKey.set(d.id, key);
      applications.push({
        key,
        id: d.id,
        method: d.method,
        code: d.code,
        title: d.title,
        kind: d.kind,
        class: d.class,
        applicable: d.applicable,
        reason: d.reason,
        amountMinor: d.amountMinor,
        shippingAmountMinor: d.shippingAmountMinor,
        value: d.applicable ? valueOf(d, currency) : null,
      });
    } else if (entry.eligible) {
      const s = entry.standalone;
      applications.push({
        key,
        id: s.id,
        method: s.method,
        code: s.code,
        title: s.title,
        kind: s.kind,
        class: s.class,
        applicable: false,
        reason: "DISCOUNT_CODE_NOT_HONOURED",
        amountMinor: 0n,
        shippingAmountMinor: 0n,
        value: null,
      });
    } else {
      const s = entry.standalone;
      applications.push({
        key,
        id: s.id,
        method: s.method,
        code: s.code,
        title: s.title,
        kind: s.kind,
        class: s.class,
        applicable: false,
        reason: s.reason,
        amountMinor: 0n,
        shippingAmountMinor: 0n,
        value: null,
      });
    }
  }

  // Consolidate synthetic function groups into clean Application entries.
  const fnAppCounter = new Map<string, number>();
  for (const group of syntheticGroups) {
    let totalAmount = 0n;
    for (const synthIdx of group.syntheticDiscountIndices) {
      const res = response.discounts[syntheticResultsOffset + synthIdx];
      if (res && res.applicable) {
        totalAmount += res.amountMinor;
      }
    }
    if (totalAmount <= 0n) continue;

    const fnId = group.candidate.fn.id;
    const index = fnAppCounter.get(fnId) ?? 0;
    fnAppCounter.set(fnId, index + 1);
    const key = `function:${fnId}:${index}`;

    for (const synthIdx of group.syntheticDiscountIndices) {
      const synthDef = syntheticDiscounts[synthIdx];
      idToKey.set(synthDef.id, key);
    }

    applications.push({
      key,
      id: null,
      functionId: fnId,
      method: "automatic",
      code: null,
      title: group.candidate.title,
      kind: group.candidate.kind,
      class: group.candidate.class,
      applicable: true,
      reason: null,
      amountMinor: totalAmount,
      shippingAmountMinor: 0n,
      value: group.candidate.value,
    });
  }

  for (const { evaluated, share } of shippingShares) {
    if (share.size === 0) continue;
    const fnId = evaluated.fn.id;
    const index = fnAppCounter.get(fnId) ?? 0;
    fnAppCounter.set(fnId, index + 1);
    const first = evaluated.candidates[0];
    applications.push({
      key: `function:${fnId}:${index}`,
      id: null,
      functionId: fnId,
      method: "automatic",
      code: null,
      title: first.title,
      kind: first.kind,
      class: "shipping",
      applicable: true,
      reason: null,
      amountMinor: 0n,
      shippingAmountMinor: selectedOption && !selectedOption.free ? share.get(selectedOption.id) ?? 0n : 0n,
      value: first.value,
    });
  }

  const orderKeys = new Set(applications.flatMap((a) => (a.class === "order" ? [a.key] : [])));
  const lineCosts = response.lines.map((line) => {
    const allocations = new Map<string, bigint>();
    for (const alloc of line.allocations) {
      const key = idToKey.get(alloc.discountId)!;
      allocations.set(key, (allocations.get(key) ?? 0n) + alloc.amountMinor);
    }
    let lineLevelMinor = line.subtotalMinor;
    for (const [key, amount] of allocations) {
      if (!orderKeys.has(key)) lineLevelMinor -= amount;
    }
    return {
      id: line.id,
      subtotalMinor: line.subtotalMinor,
      totalMinor: line.totalMinor,
      lineLevelTotalMinor: lineLevelMinor,
      unitMinor: line.unitMinor,
      listMinor: line.listMinor,
      compareAtMinor: line.compareAtMinor,
      saleApplied: line.saleApplied,
      allocations,
    };
  });

  const discountCodes: DiscountResult[] = applications.flatMap((a) =>
    a.method === "automatic"
      ? []
      : [
          a.applicable
            ? { code: a.code ?? "", applicable: true as const, value: a.value!, amountMinor: a.amountMinor }
            : { code: a.code ?? "", applicable: false as const, reason: a.reason! },
        ],
  );

  return {
    subtotalMinor: response.subtotalMinor,
    discountMinor: response.discountMinor,
    totalMinor: response.subtotalMinor - response.discountMinor,
    checkoutChargeMinor: response.subtotalMinor,
    lineLevelSubtotalMinor: lineCosts.reduce((sum, l) => sum + l.lineLevelTotalMinor, 0n),
    giftCardMinor: response.giftCardMinor,
    payableMinor: response.payableMinor,
    giftCards: response.giftCards,
    lines: lineCosts,
    discountCodes,
    applications,
    engine: response,
  };
  };

  // Shopify keeps the combination that leaves the shopper the lowest total, so price every maximal
  // compatible set (the greedy set first, so ties keep the old pick) and keep the cheapest.
  const compatible = (a: PoolCandidate, b: PoolCandidate) =>
    mutuallyCombine(a.classes, a.combinesWith, b.classes, b.combinesWith);
  const greedy: PoolCandidate[] = [];
  for (const candidate of pool) {
    if (greedy.every((existing) => compatible(candidate, existing))) greedy.push(candidate);
  }
  const saved = (r: CartPricing) => r.engine.discountMinor + r.engine.shippingDiscountMinor;
  let best = build(greedy);
  if (pool.length > 1 && pool.length <= MAX_SET_SEARCH) {
    const sets: PoolCandidate[][] = [];
    const extend = (set: PoolCandidate[], from: number) => {
      let extended = false;
      for (let i = from; i < pool.length; i++) {
        if (set.every((existing) => compatible(pool[i], existing))) {
          extended = true;
          extend([...set, pool[i]], i + 1);
        }
      }
      // Maximal when no candidate outside the set (before or after) can still join.
      if (!extended && pool.every((c) => set.includes(c) || !set.every((m) => compatible(c, m)))) {
        sets.push(set);
      }
    };
    extend([], 0);
    for (const set of sets) {
      if (set.length === greedy.length && set.every((c) => greedy.includes(c))) continue;
      const candidate = build(set);
      if (saved(candidate) > saved(best)) best = candidate;
    }
  }
  return best;
}
