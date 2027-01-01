// What a selling plan adds to checkout: the plan a snapshot line is bought on, how it becomes a Stripe recurring price, and what its trial charges.
import type Stripe from "stripe";
import type { SnapshotLine } from "../checkout/start.ts";
import type { IntervalUnit } from "../db/schema.ts";
import { minMinor, multiplyMinor, negateMinor, shareMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { effectiveStripeTaxCode } from "../tax/product-tax-code.ts";
import type { PlanInfo } from "./plans.ts";

/** The part of a plan a checkout line keeps (the plan may change or go away later; the contract is made from this). */
export type LinePlan = {
  id: string; legacyId?: string; name: string; groupName: string;
  billingInterval: IntervalUnit; billingIntervalCount: number; deliveryInterval: IntervalUnit; deliveryIntervalCount: number;
  /** Days before the first charge (Stripe's `trial_period_days`). Absent on a checkout started before plans had trials: none. */
  trialDays?: number;
};

/** A SUBSCRIPTION plan's line plan: its intervals are set (db/0895 cm__selling_plans_category_terms_ck). */
export const subscriptionPlanOf = ({ plan, group }: PlanInfo): LinePlan => ({
  id: plan.id, legacyId: String(plan.legacyId), name: plan.name, groupName: group.name,
  billingInterval: plan.billingInterval!, billingIntervalCount: plan.billingIntervalCount!,
  deliveryInterval: plan.deliveryInterval!, deliveryIntervalCount: plan.deliveryIntervalCount!, trialDays: plan.trialDays,
});

const STRIPE_INTERVAL = { DAY: "day", WEEK: "week", MONTH: "month", YEAR: "year" } as const;

export const recurringParams = (plan: Pick<LinePlan, "billingInterval" | "billingIntervalCount">): Stripe.Checkout.SessionCreateParams.LineItem.PriceData.Recurring => ({
  interval: STRIPE_INTERVAL[plan.billingInterval], interval_count: plan.billingIntervalCount,
});

/**
 * The plan a subscription's shipping recurs on, or null when its shipping is charged once. A renewal is a delivery: when a line on a plan is shipped,
 * the rate the checkout charged recurs on the plan's schedule, so Stripe bills it on every cycle's invoice and each renewal order carries it. When
 * no line on a plan is shipped (the shipped lines are bought once), the shipping is charged once, on the first invoice.
 */
export const recurringShippingPlan = (lines: readonly { sellingPlan?: LinePlan; requiresShipping: boolean }[]): LinePlan | null =>
  lines.some((l) => l.sellingPlan && l.requiresShipping) && lines.filter((l) => l.sellingPlan).length < STRIPE_MAX_RECURRING_ITEMS
    ? lines.find((l) => l.sellingPlan)!.sellingPlan! : null;

/**
 * Stripe takes at most 20 recurring items in a subscription session (stripe-node Checkout/Sessions.d.ts, line_items). Recurring shipping takes one: a
 * cart of 20 plan lines charges its shipping once, on the first invoice, and its renewals bill no shipping (docs/subscriptions.md).
 */
export const STRIPE_MAX_RECURRING_ITEMS = 20;

/**
 * Whether a subscription checkout charges no shipping at all: a trial whose lines are all on the plan, with shipping that cannot recur (the 20
 * recurring items are full). Stripe would charge a one-time shipping line at signup, during the free trial, and Checkout cannot put it on the invoice
 * at the trial's end (no `add_invoice_items` in `subscription_data`). So it is not charged: neither at signup nor on renewals (docs/subscriptions.md).
 */
export const trialShippingWaived = (lines: readonly { sellingPlan?: LinePlan; requiresShipping: boolean }[]): boolean =>
  trialDaysOf(lines) > 0 && lines.every((l) => l.sellingPlan) && lines.some((l) => l.requiresShipping) && !recurringShippingPlan(lines);

/**
 * The session metadata that records the shipping a subscription session asked Stripe to bill on every cycle, in minor units. What a contract and a
 * trial's signup take as recurring shipping is what the session asked for, never what the cart would ask for now: a session made before sessions
 * recorded it charged its shipping once, and its renewals bill the lines alone.
 */
export const RECURRING_SHIPPING_KEY = "archway_recurring_shipping_minor";

/** Session metadata flag set when a subscription checkout net-prices one-time lines directly with no session coupon. */
export const SUBSCRIPTION_NET_ONETIME_KEY = "archway_net_onetime_lines";

export const recurringShippingMetadata = (shippingMinor: bigint): Record<string, string> =>
  shippingMinor > 0n ? { [RECURRING_SHIPPING_KEY]: shippingMinor.toString() } : {};

/** The shipping a completed session asked Stripe to bill on every cycle: 0 when its metadata does not say (a one-time shipping line, or none). */
export function requestedRecurringShipping(metadata: Record<string, string> | null | undefined): bigint {
  const value = metadata?.[RECURRING_SHIPPING_KEY];
  return value && /^[1-9]\d{0,17}$/.test(value) ? BigInt(value) : 0n;
}

/** A subscription checkout's trial, in days (0: none). Its plan lines share one Stripe subscription, so one trial (start.ts refuses plans that differ). */
export const trialDaysOf = (lines: readonly { sellingPlan?: LinePlan }[]): number => lines.find((l) => l.sellingPlan)?.sellingPlan?.trialDays ?? 0;

/**
 * What a trial's signup order is, or null when the checkout has no trial. Stripe charges nothing at signup for the lines on the plan, nor for the
 * shipping that recurs with them: both are billed from the trial's end, by the first cycle's invoice, which makes its own order. So the signup order
 * ships the first delivery free: each plan line is taken to nothing by a "Free trial" discount, and the recurring shipping (`shippingRecurs`: the
 * session asked for it, requestedRecurringShipping) is not charged. What is charged at signup is every line bought once and the shipping charged once,
 * less the session's one coupon (signupCoupon). Stripe spreads that coupon over all of them, shipping included; each takes what Stripe's receipt put
 * on it (`receipt`: the discount of each session line item, by cart line id, and of the shipping line), or, without a complete receipt, Stripe's
 * documented split (stripeCouponSplit). The shipping is recorded net of its part, as a shipping discount is, and the code is credited what it took off
 * the lines (the order's discount rows add up to its discount).
 */
export function trialSignup(lines: SnapshotLine[], shippingMinor: bigint, shippingRecurs: boolean,
  receipt?: { lines: ReadonlyMap<string, bigint>; shipping: bigint } | null,
  tax?: { total: bigint; shipping: bigint },
  opts?: { netOneTimeLines?: boolean }): { lines: SnapshotLine[]; discountMinor: bigint; shippingMinor: bigint } | null {
  if (!trialDaysOf(lines)) return null;
  const before = sumMinor(lines.map((l) => BigInt(l.discountMinor)));
  const payable = lines.flatMap((l, i) => (l.sellingPlan ? [] : [i]));
  const shipping = shippingRecurs || trialShippingWaived(lines) ? 0n : shippingMinor;
  const out = lines.map((l) => ({ ...l }));
  let shippingDiscount = 0n;
  if (!opts?.netOneTimeLines) {
    const { couponMinor: coupon, parts } = signupCoupon(lines, before);
    const weights = [...payable.map((i) => grossOf(lines[i])), ...(shipping > 0n ? [shipping] : [])];
    const told = receipt && payable.every((i) => receipt.lines.has(lines[i].lineId))
      ? [...payable.map((i) => receipt.lines.get(lines[i].lineId)!), ...(shipping > 0n ? [receipt.shipping] : [])] : null;
    const split = told && sumMinor(told) === coupon && told.every((d, k) => d >= 0n && d <= weights[k]) ? told : stripeCouponSplit(coupon, weights);
    // Each discount's part of the coupon goes to the lines in cart order.
    const left = parts.map((p) => p.amount);
    let kindAt = 0;
    const take = (need: bigint): Allocation[] => {
      const taken: Allocation[] = [];
      while (need > 0n && kindAt < parts.length) {
        const part = minMinor(need, left[kindAt]);
        if (part > 0n) taken.push({ ...parts[kindAt].allocation, amountMinor: part.toString() });
        left[kindAt] = subtractMinor(left[kindAt], part);
        need = subtractMinor(need, part);
        if (left[kindAt] === 0n) kindAt++;
      }
      return taken;
    };
    for (const [n, i] of payable.entries()) out[i] = { ...lines[i], discountMinor: split[n].toString(), allocations: take(split[n]) };
    shippingDiscount = shipping > 0n ? split[payable.length] : 0n;
  }
  // A trial item can quote tax on its recurring price. Discard it only when the lines and shipping billed now
  // account for the entire session tax. Any other mismatch still reaches the order's normal reconciliation.
  const excludesPlanTax = tax && lines.every(l => l.taxMinor !== undefined) &&
    sumMinor([shipping > 0n ? tax.shipping : 0n, ...payable.map(i => BigInt(lines[i].taxMinor!))]) === tax.total;
  // A plan line costs nothing at signup: the trial takes its whole amount, and no code is credited with any of it.
  for (const [i, l] of lines.entries()) {
    if (!l.sellingPlan) continue;
    const whole = grossOf(l);
    out[i] = { ...l, discountMinor: whole.toString(), allocations: whole > 0n ? [{ code: "Free trial", discountCodeId: null, kind: "percentage", percentOff: "100", amountMinor: whole.toString() }] : [] };
    if (excludesPlanTax && l.sellingPlan.trialDays && BigInt(l.taxMinor!) > 0n) out[i].taxMinor = "0";
  }
  const after = sumMinor(out.map((l) => BigInt(l.discountMinor)));
  return { lines: out, discountMinor: subtractMinor(after, before), shippingMinor: subtractMinor(shipping, shippingDiscount) };
}

/**
 * Stripe's split of one amount_off coupon over the lines of an invoice, as its documentation shows it (5.00 over 10.00 and 20.00 is 1.66 and 3.34,
 * docs.stripe.com/billing/subscriptions/prorations): each line's share of the coupon rounded down, and the cents left over to the largest line (the
 * last of equal ones). The example fits this rule; Stripe does not state it. The order uses it only when it has no receipt from Stripe.
 */
export function stripeCouponSplit(couponMinor: bigint, amounts: readonly bigint[]): bigint[] {
  const whole = sumMinor(amounts);
  if (couponMinor <= 0n || whole <= 0n) return amounts.map(() => 0n);
  const coupon = minMinor(couponMinor, whole);
  const shares = amounts.map((a) => shareMinor(coupon, a, whole));
  let rest = subtractMinor(coupon, sumMinor(shares));
  const largestFirst = amounts.map((_, i) => i).sort((x, y) => (amounts[x] === amounts[y] ? y - x : amounts[x] > amounts[y] ? -1 : 1));
  for (const i of largestFirst) {
    const more = minMinor(rest, subtractMinor(amounts[i], shares[i]));
    shares[i] = sumMinor([shares[i], more]);
    rest = subtractMinor(rest, more);
  }
  return shares;
}

type Allocation = SnapshotLine["allocations"][number];

/**
 * The share of a plan line's price Stripe charges at checkout, in percent: nothing while the plan's trial runs (its first charge is at the trial's
 * end), else all of it. Every quote of what is due at checkout takes it from here: the plan, the cart, the payment page.
 */
export const checkoutChargePercent = (plan: { trialDays?: number } | null | undefined): 0 | 100 => (plan?.trialDays ? 0 : 100);

/** What Stripe charges at checkout of `amountMinor`, the price of a line on `plan` (or on none). */
export const checkoutChargeOf = (plan: { trialDays?: number } | null | undefined, amountMinor: bigint): bigint => (checkoutChargePercent(plan) === 0 ? 0n : amountMinor);

type SignupCheckout = { lines: readonly (CouponLine & { requiresShipping: boolean })[]; discountMinor: bigint; shippingMinor: bigint };

/**
 * What a trial's checkout charges now, before tax: the lines off a plan less the coupon Stripe applies to them (signupCouponMinor), and the shipping
 * unless it recurs with the plan. Null when the checkout has no trial: its total is due.
 */
export function trialSignupTotals(c: SignupCheckout) {
  if (!trialDaysOf(c.lines)) return null;
  const subtotalMinor = sumMinor(c.lines.map(l => checkoutChargeOf(l.sellingPlan, grossOf(l))));
  const discountMinor = signupCouponMinor(c.lines, c.discountMinor);
  const shippingMinor = recurringShippingPlan(c.lines) || trialShippingWaived(c.lines) ? 0n : c.shippingMinor;
  const totalMinor = sumMinor([subtractMinor(subtotalMinor, discountMinor), shippingMinor]);
  return { subtotalMinor, discountMinor, shippingMinor, totalMinor };
}

export function dueAtSignupMinor(c: SignupCheckout): bigint | null {
  return trialSignupTotals(c)?.totalMinor ?? null;
}

/** What a line costs before its discounts. */
const grossOf = (l: { unitMinor: string; quantity: number }) => multiplyMinor(BigInt(l.unitMinor), BigInt(l.quantity));

/**
 * The discount a trial session's one coupon can take at signup: Stripe applies it to the first invoice, where only the lines off a plan are payable.
 * Each discount counts only toward the payable lines it applies to (the lines the cart allocated it to): a code for the trial's product takes nothing
 * off a line of another product. A cart's discount past those lines' cost is not sent.
 */
export function signupCouponMinor(lines: readonly CouponLine[], discountMinor: bigint): bigint {
  return trialDaysOf(lines) ? signupCoupon(lines, discountMinor).couponMinor : discountMinor;
}

type CouponLine = { sellingPlan?: LinePlan; unitMinor: string; quantity: number; allocations?: readonly Allocation[]; discountsApplying?: readonly string[] };
const keyOf = (a: Allocation) => a.discountCodeId ?? `fn:${a.functionId ?? ""}:${a.code}:${a.kind}:${a.percentOff ?? ""}`;
/** Whether a discount applies to a line: by its rules (`discountsApplying`), or, for a function discount or an older checkout, by a share of it. */
const covers = (l: CouponLine, a: Allocation) => (a.discountCodeId !== null && (l.discountsApplying?.includes(a.discountCodeId) ?? false))
  || (l.allocations ?? []).some((x) => keyOf(x) === keyOf(a) && BigInt(x.amountMinor) > 0n);

/** A trial's coupon and each discount's part of it: what it took off the payable lines it applies to, all capped at what is payable. */
function signupCoupon(lines: readonly CouponLine[], discountMinor: bigint): { couponMinor: bigint; parts: { allocation: Allocation; amount: bigint }[] } {
  const payable = lines.filter((l) => !l.sellingPlan);
  const payableMinor = sumMinor(payable.map(grossOf));
  // A checkout saved before its lines kept their discounts: the cart's discount, up to what is payable.
  if (lines.every((l) => !l.allocations?.length)) return { couponMinor: minMinor(discountMinor, payableMinor), parts: [] };
  const kinds = new Map<string, { allocation: Allocation; amount: bigint }>();
  for (const l of lines) {
    for (const a of l.allocations ?? []) {
      const kind = kinds.get(keyOf(a)) ?? { allocation: a, amount: 0n };
      kinds.set(keyOf(a), { ...kind, amount: sumMinor([kind.amount, BigInt(a.amountMinor)]) });
    }
  }
  const wanted = [...kinds.values()].map((k) => ({ allocation: k.allocation, amount: minMinor(k.amount, sumMinor(payable.filter((l) => covers(l, k.allocation)).map(grossOf))) }));
  const total = sumMinor(wanted.map((k) => k.amount));
  if (total <= payableMinor) return { couponMinor: total, parts: wanted.filter((k) => k.amount > 0n) };
  const capped = stripeCouponSplit(payableMinor, wanted.map((k) => k.amount));
  return { couponMinor: payableMinor, parts: wanted.map((k, i) => ({ ...k, amount: capped[i] })).filter((k) => k.amount > 0n) };
}

/**
 * Why a trial checkout cannot carry its discount, or null when it can. Checkout takes one amount_off coupon, and Stripe spreads it over every payable
 * line: a code that applies to some of the payable lines and not to others would come off the others too. Such a cart is refused before Stripe, and the
 * shopper can remove the code. An automatic discount cannot be removed, so it is not refused: Stripe spreads it, the shopper pays what the cart quoted,
 * and the order holds Stripe's split. `codes` are the codes the shopper entered; an automatic discount's allocation carries its title instead.
 */
export function trialCouponRefusal(lines: readonly CouponLine[], codes: readonly string[]): string | null {
  if (!trialDaysOf(lines)) return null;
  const payable = lines.filter((l) => !l.sellingPlan && grossOf(l) > 0n);
  const kinds = new Map<string, Allocation>();
  for (const l of lines) for (const a of l.allocations ?? []) if (BigInt(a.amountMinor) > 0n && codes.includes(a.code)) kinds.set(keyOf(a), a);
  const partial = [...kinds.values()].find((a) => { const on = payable.filter((l) => covers(l, a)).length; return on > 0 && on < payable.length; });
  return partial ? `${partial.code} applies to some of the items charged now and not to others. A cart with a free trial can take a discount only when it applies to every item charged now. Remove the discount, or the items it does not apply to.` : null;
}

export type SubscriptionDiscountPlan =
  | { kind: "ok"; couponMinor: bigint; netOneTimeLines: boolean }
  | { kind: "refused"; message: string };

type SubscriptionTaxLine = Pick<SnapshotLine, "sellingPlan" | "unitMinor" | "quantity" | "discountMinor" | "requiresShipping" | "discountable" | "taxable" | "taxCode" | "allocations" | "discountsApplying">;

export function hasDifferingTaxTreatment(lines: readonly SubscriptionTaxLine[]): boolean {
  const priced = lines.filter((l) => grossOf(l) > 0n);
  if (priced.length < 2) return false;
  const firstTaxable = priced[0].taxable !== false;
  const firstCode = effectiveStripeTaxCode(priced[0]);
  return priced.some((l) => (l.taxable !== false) !== firstTaxable || effectiveStripeTaxCode(l) !== firstCode);
}

export function hasTargetedDiscountRules(lines: readonly SubscriptionTaxLine[]): boolean {
  const priced = lines.filter((l) => grossOf(l) > 0n);
  if (priced.length < 2 || priced.some((l) => l.discountsApplying === undefined)) return false;
  const key = (l: SubscriptionTaxLine) => [...l.discountsApplying!].sort().join(",");
  const first = key(priced[0]);
  return priced.some((l) => key(l) !== first);
}

export function hasNonProportionalLineDiscounts(lines: readonly SubscriptionTaxLine[]): boolean {
  const priced = lines.flatMap((l) => {
    const gross = grossOf(l);
    return gross > 0n ? [{ gross, discount: BigInt(l.discountMinor) }] : [];
  });
  if (priced.length < 2) return false;
  return priced.some((a) => priced.some((b) => {
    const gap = subtractMinor(multiplyMinor(a.discount, b.gross), multiplyMinor(b.discount, a.gross));
    return multiplyMinor(2n, gap < 0n ? negateMinor(gap) : gap) > sumMinor([a.gross, b.gross]);
  }));
}

function exactProportionalLineDiscounts(lines: readonly SubscriptionTaxLine[], couponMinor: bigint): boolean {
  const priced = lines.flatMap((l) => {
    const gross = grossOf(l);
    return gross > 0n ? [{ gross, discount: BigInt(l.discountMinor) }] : [];
  });
  if (!priced.length) return false;
  const totalGross = sumMinor(priced.map((p) => p.gross));
  if (sumMinor(priced.map((p) => p.discount)) !== couponMinor) return false;
  return priced.every((p) => multiplyMinor(couponMinor, p.gross) === multiplyMinor(p.discount, totalGross));
}

function trialOneTimeAllocationsExact(lines: readonly SubscriptionTaxLine[], signupDiscount: bigint): boolean {
  const oneTime = lines.filter((l) => !l.sellingPlan);
  const oneTimeDiscount = sumMinor(oneTime.map((l) => BigInt(l.discountMinor)));
  if (oneTimeDiscount !== signupDiscount) return false;
  if (oneTime.some((l) => BigInt(l.discountMinor) < 0n || BigInt(l.discountMinor) > grossOf(l))) return false;
  const trialLines = lines.filter((l) => Boolean(l.sellingPlan));
  for (const l of trialLines) {
    for (const a of l.allocations ?? []) {
      if (BigInt(a.amountMinor) <= 0n) continue;
      const coveredPayable = oneTime.filter((o) => grossOf(o) > 0n && covers(o, a));
      if (coveredPayable.some((o) => BigInt(o.discountMinor) < grossOf(o))) return false;
    }
  }
  return true;
}

const STRIPE_TAX_SUBSCRIPTION_REFUSAL =
  "This discount cannot be accurately allocated for Stripe Tax on this subscription checkout without altering renewal prices or distorting taxable versus exempt amounts. Remove the discount, or purchase one-time and recurring items separately.";

/**
 * Decides how a subscription checkout sends merchandise discounts to Stripe without altering future renewal prices or
 * distorting Stripe Tax basis across items with different tax treatment or first-invoice shipping.
 */
export function planSubscriptionDiscounts(input: {
  lines: readonly SubscriptionTaxLine[];
  discountMinor: bigint;
  discountCodes: readonly string[];
  shippingMinor: bigint;
  stripeTax: boolean;
}): SubscriptionDiscountPlan {
  const { lines, discountMinor, discountCodes, shippingMinor, stripeTax } = input;
  if (discountMinor <= 0n) return { kind: "ok", couponMinor: 0n, netOneTimeLines: false };
  const hasTrial = trialDaysOf(lines) > 0;
  if (!stripeTax) {
    if (hasTrial) {
      const partial = trialCouponRefusal(lines, discountCodes);
      if (partial) return { kind: "refused", message: partial };
      return { kind: "ok", couponMinor: signupCouponMinor(lines, discountMinor), netOneTimeLines: false };
    }
    return { kind: "ok", couponMinor: discountMinor, netOneTimeLines: false };
  }

  const shippingRecurs = recurringShippingPlan(lines) !== null;
  const shippingBilledNow = shippingMinor > 0n && !trialShippingWaived(lines) && !(hasTrial && shippingRecurs);
  const oneTime = lines.filter((l) => !l.sellingPlan);
  const recurring = lines.filter((l) => Boolean(l.sellingPlan));

  if (hasTrial) {
    const signup = signupCoupon(lines, discountMinor);
    if (signup.couponMinor <= 0n) return { kind: "ok", couponMinor: 0n, netOneTimeLines: false };
    if (trialOneTimeAllocationsExact(lines, signup.couponMinor)) {
      return { kind: "ok", couponMinor: 0n, netOneTimeLines: true };
    }
    const partial = trialCouponRefusal(lines, discountCodes);
    if (partial) return { kind: "refused", message: partial };
    const payableOneTime = oneTime.filter((l) => grossOf(l) > 0n);
    const everyPartCoversAll = signup.parts.every((p) => payableOneTime.every((l) => covers(l, p.allocation)));
    if (
      !shippingBilledNow &&
      payableOneTime.length > 0 &&
      !hasDifferingTaxTreatment(payableOneTime) &&
      !payableOneTime.some((l) => l.discountable === false) &&
      everyPartCoversAll
    ) {
      return { kind: "ok", couponMinor: signup.couponMinor, netOneTimeLines: false };
    }
    return { kind: "refused", message: STRIPE_TAX_SUBSCRIPTION_REFUSAL };
  }

  const recurringDiscount = sumMinor(recurring.map((l) => BigInt(l.discountMinor)));
  const oneTimeDiscount = sumMinor(oneTime.map((l) => BigInt(l.discountMinor)));
  if (recurringDiscount === 0n && oneTimeDiscount > 0n && oneTimeDiscount === discountMinor) {
    if (oneTime.every((l) => BigInt(l.discountMinor) >= 0n && BigInt(l.discountMinor) <= grossOf(l))) {
      return { kind: "ok", couponMinor: 0n, netOneTimeLines: true };
    }
  }
  const pricedLines = lines.filter((l) => grossOf(l) > 0n);
  if (!shippingBilledNow && pricedLines.length > 0) {
    if (exactProportionalLineDiscounts(pricedLines, discountMinor)) {
      return { kind: "ok", couponMinor: discountMinor, netOneTimeLines: false };
    }
    if (
      !hasDifferingTaxTreatment(pricedLines) &&
      !pricedLines.some((l) => l.discountable === false) &&
      !hasTargetedDiscountRules(pricedLines) &&
      !hasNonProportionalLineDiscounts(pricedLines)
    ) {
      return { kind: "ok", couponMinor: discountMinor, netOneTimeLines: false };
    }
  }
  return { kind: "refused", message: STRIPE_TAX_SUBSCRIPTION_REFUSAL };
}
