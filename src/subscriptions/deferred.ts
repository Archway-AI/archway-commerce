// Pre-order and try-before-you-buy plans (db/0895, Shopify's SellingPlanCategory PRE_ORDER and TRY_BEFORE_YOU_BUY). Such a plan does not recur: the
// line is bought once, checkout charges part of it (the checkout charge), and the rest is charged later (the remaining balance), when the plan's
// trigger says. These are the plan's terms as the admin writes them, as a checkout snapshot keeps them, and what they charge.
import { WriteError, assertKnownKeys, object } from "../admin/input.ts";
import { int, oneOf } from "../content/input.ts";
import type { BalanceTrigger, CheckoutChargeType, FulfillmentTrigger, PlanCategory } from "../db/schema.ts";
import { amountIn } from "../markets/store.ts";
import type { Presentment } from "../markets/store.ts";
import { minMinor, multiplyMinor, shareMinorRounded, subtractMinor, sumMinor } from "../money/money.ts";

export type DeferredCategory = Exclude<PlanCategory, "SUBSCRIPTION">;
export const CATEGORIES = ["SUBSCRIPTION", "PRE_ORDER", "TRY_BEFORE_YOU_BUY"] as const satisfies readonly PlanCategory[];
const CHARGE_TYPES = ["PERCENTAGE", "PRICE"] as const satisfies readonly CheckoutChargeType[];
const BALANCE_TRIGGERS = ["NO_REMAINING_BALANCE", "EXACT_TIME", "TIME_AFTER_CHECKOUT"] as const satisfies readonly BalanceTrigger[];
const FULFILLMENT_TRIGGERS = ["ASAP", "EXACT_TIME", "UNKNOWN"] as const satisfies readonly FulfillmentTrigger[];
/** A PERCENTAGE charge is in basis points: 10000 is the whole line. */
export const WHOLE_BASIS_POINTS = 10_000n;
/** The most a percentage checkout charge can be, in basis points (100%). */
export const MAX_PERCENT_BP = 10_000;
/** A checkout charge's basis points as the percentage Shopify's SellingPlanCheckoutChargePercentageValue shows (2500 is 25). */
export const percentOf = (bp: string): number => Number(bp) / 100;
const MAX_AFTER_DAYS = 365;
const MAX_PRICE_MINOR = 2_000_000_000;

/**
 * A deferred plan's terms. JSON-safe, as a checkout snapshot keeps them: the charge's value is the decimal text of a bigint (basis points or minor
 * units per unit), times are ISO 8601. Each time is set exactly when its trigger needs it.
 */
export type DeferredTerms = {
  category: DeferredCategory;
  checkoutCharge: { type: CheckoutChargeType; value: string };
  remainingBalanceChargeTrigger: BalanceTrigger;
  remainingBalanceChargeExactTime: string | null;
  remainingBalanceChargeAfterDays: number | null;
  fulfillmentTrigger: FulfillmentTrigger;
  fulfillmentExactTime: string | null;
};

type PlanColumns = {
  category: PlanCategory; checkoutChargeType: CheckoutChargeType; checkoutChargeValue: bigint | null;
  remainingBalanceChargeTrigger: BalanceTrigger | null; remainingBalanceChargeExactTime: Date | null; remainingBalanceChargeAfterDays: number | null;
  fulfillmentTrigger: FulfillmentTrigger | null; fulfillmentExactTime: Date | null;
};

/** The plan's deferred terms, or null for a subscription. The database's CHECK (db/0895) guarantees the columns a deferred plan needs. */
export function termsOf(plan: PlanColumns): DeferredTerms | null {
  if (plan.category === "SUBSCRIPTION") return null;
  return {
    category: plan.category,
    checkoutCharge: { type: plan.checkoutChargeType, value: String(plan.checkoutChargeValue ?? 0n) },
    remainingBalanceChargeTrigger: plan.remainingBalanceChargeTrigger!,
    remainingBalanceChargeExactTime: plan.remainingBalanceChargeExactTime?.toISOString() ?? null,
    remainingBalanceChargeAfterDays: plan.remainingBalanceChargeAfterDays,
    fulfillmentTrigger: plan.fulfillmentTrigger!,
    fulfillmentExactTime: plan.fulfillmentExactTime?.toISOString() ?? null,
  };
}

/** The columns a plan stores for `terms` (null terms: a subscription's). */
export const termColumns = (terms: DeferredTerms | null) => terms === null ? {
  category: "SUBSCRIPTION" as const, checkoutChargeType: "PERCENTAGE" as const, checkoutChargeValue: null, remainingBalanceChargeTrigger: null,
  remainingBalanceChargeExactTime: null, remainingBalanceChargeAfterDays: null, fulfillmentTrigger: null, fulfillmentExactTime: null,
} : {
  category: terms.category, checkoutChargeType: terms.checkoutCharge.type, checkoutChargeValue: BigInt(terms.checkoutCharge.value),
  remainingBalanceChargeTrigger: terms.remainingBalanceChargeTrigger,
  remainingBalanceChargeExactTime: terms.remainingBalanceChargeExactTime ? new Date(terms.remainingBalanceChargeExactTime) : null,
  remainingBalanceChargeAfterDays: terms.remainingBalanceChargeAfterDays, fulfillmentTrigger: terms.fulfillmentTrigger,
  fulfillmentExactTime: terms.fulfillmentExactTime ? new Date(terms.fulfillmentExactTime) : null,
};

/** A PRICE charge is in the shop's currency: in a market it is converted as a plan's fixed amounts are (markets/apply.ts presentPlan). */
export function presentTerms(terms: DeferredTerms, p: Presentment | null): DeferredTerms {
  if (!p || terms.checkoutCharge.type !== "PRICE") return terms;
  return { ...terms, checkoutCharge: { type: "PRICE", value: amountIn(p, BigInt(terms.checkoutCharge.value)).toString() } };
}

/**
 * What checkout charges of a line on the plan that costs `lineMinor` for `quantity` units, after its discounts. A percentage takes its share of the
 * line, rounded half up; a price is charged per unit, never more than the line costs.
 */
export function checkoutChargeOf(terms: DeferredTerms, lineMinor: bigint, quantity: number): bigint {
  const value = BigInt(terms.checkoutCharge.value);
  return terms.checkoutCharge.type === "PERCENTAGE"
    ? shareMinorRounded(lineMinor, value, WHOLE_BASIS_POINTS)
    : minMinor(multiplyMinor(value, BigInt(quantity)), lineMinor);
}

/** What the plan leaves to pay of the line after checkout. */
export const remainingBalanceOf = (terms: DeferredTerms, lineMinor: bigint, quantity: number): bigint =>
  subtractMinor(lineMinor, checkoutChargeOf(terms, lineMinor, quantity));

/** When the remaining balance is due for an order placed at `placedAt`: null when the plan leaves none. */
export function balanceDueAt(terms: DeferredTerms, placedAt: Date): Date | null {
  switch (terms.remainingBalanceChargeTrigger) {
    case "EXACT_TIME": return new Date(terms.remainingBalanceChargeExactTime!);
    case "TIME_AFTER_CHECKOUT": return new Date(placedAt.getTime() + terms.remainingBalanceChargeAfterDays! * 86_400_000);
    default: return null;
  }
}

/** The part of the terms that is the order's, not the line's: one checkout collects one balance and fulfils on one schedule. */
export const scheduleKey = (t: DeferredTerms) => JSON.stringify([t.remainingBalanceChargeTrigger, t.remainingBalanceChargeExactTime,
  t.remainingBalanceChargeAfterDays, t.fulfillmentTrigger, t.fulfillmentExactTime]);

// ---- the admin's REST shape ---------------------------------------------------------------------

/** A deferred plan's `billing` and `delivery` as the admin reads and writes them (src/subscriptions/plans.ts present and planInput). */
export const termsView = (t: DeferredTerms) => ({
  billing: {
    checkoutCharge: { type: t.checkoutCharge.type, value: Number(t.checkoutCharge.value) },
    remainingBalanceChargeTrigger: t.remainingBalanceChargeTrigger, remainingBalanceChargeExactTime: t.remainingBalanceChargeExactTime,
    remainingBalanceChargeAfterDays: t.remainingBalanceChargeAfterDays,
  },
  delivery: { fulfillmentTrigger: t.fulfillmentTrigger, fulfillmentExactTime: t.fulfillmentExactTime },
});

function time(value: unknown, field: string): string {
  const at = typeof value === "string" ? new Date(value) : new Date(NaN);
  if (Number.isNaN(at.getTime())) throw new WriteError(400, `${field} must be a date and time (ISO 8601)`);
  return at.toISOString();
}

/** Reads a deferred plan's `billing` and `delivery`. Every time and day count its trigger needs is required, and none it does not need is taken. */
export function termsInput(category: DeferredCategory, rawBilling: unknown, rawDelivery: unknown, at: string): DeferredTerms {
  const billing = object(rawBilling, `${at}.billing`);
  assertKnownKeys(billing, ["checkoutCharge", "remainingBalanceChargeTrigger", "remainingBalanceChargeExactTime", "remainingBalanceChargeAfterDays"], `${at}.billing`);
  const charge = object(billing.checkoutCharge, `${at}.billing.checkoutCharge`);
  assertKnownKeys(charge, ["type", "value"], `${at}.billing.checkoutCharge`);
  const type = oneOf(charge.type, `${at}.billing.checkoutCharge.type`, CHARGE_TYPES);
  const value = int(charge.value, `${at}.billing.checkoutCharge.value`, type === "PERCENTAGE" ? MAX_PERCENT_BP : MAX_PRICE_MINOR);
  if (value === undefined) throw new WriteError(400, `${at}.billing.checkoutCharge.value is required`);
  const trigger = oneOf(billing.remainingBalanceChargeTrigger, `${at}.billing.remainingBalanceChargeTrigger`, BALANCE_TRIGGERS);
  const whole = type === "PERCENTAGE" && BigInt(value) === WHOLE_BASIS_POINTS;
  if ((trigger === "NO_REMAINING_BALANCE") !== whole) {
    throw new WriteError(400, `${at}.billing.remainingBalanceChargeTrigger is NO_REMAINING_BALANCE exactly when checkout charges the whole price (PERCENTAGE 10000)`);
  }
  const exact = trigger === "EXACT_TIME" ? time(billing.remainingBalanceChargeExactTime, `${at}.billing.remainingBalanceChargeExactTime`) : null;
  const afterDays = trigger === "TIME_AFTER_CHECKOUT" ? int(billing.remainingBalanceChargeAfterDays, `${at}.billing.remainingBalanceChargeAfterDays`, MAX_AFTER_DAYS) : null;
  if (trigger === "TIME_AFTER_CHECKOUT" && (!afterDays || afterDays < 1)) throw new WriteError(400, `${at}.billing.remainingBalanceChargeAfterDays must be from 1 to ${MAX_AFTER_DAYS}`);
  if (trigger !== "EXACT_TIME" && billing.remainingBalanceChargeExactTime != null) throw new WriteError(400, `${at}.billing.remainingBalanceChargeExactTime is only for EXACT_TIME`);
  if (trigger !== "TIME_AFTER_CHECKOUT" && billing.remainingBalanceChargeAfterDays != null) throw new WriteError(400, `${at}.billing.remainingBalanceChargeAfterDays is only for TIME_AFTER_CHECKOUT`);
  const delivery = object(rawDelivery, `${at}.delivery`);
  assertKnownKeys(delivery, ["fulfillmentTrigger", "fulfillmentExactTime"], `${at}.delivery`);
  const fulfillment = oneOf(delivery.fulfillmentTrigger, `${at}.delivery.fulfillmentTrigger`, FULFILLMENT_TRIGGERS);
  if (fulfillment !== "EXACT_TIME" && delivery.fulfillmentExactTime != null) throw new WriteError(400, `${at}.delivery.fulfillmentExactTime is only for EXACT_TIME`);
  return {
    category, checkoutCharge: { type, value: String(value) }, remainingBalanceChargeTrigger: trigger, remainingBalanceChargeExactTime: exact,
    remainingBalanceChargeAfterDays: afterDays ?? null, fulfillmentTrigger: fulfillment,
    fulfillmentExactTime: fulfillment === "EXACT_TIME" ? time(delivery.fulfillmentExactTime, `${at}.delivery.fulfillmentExactTime`) : null,
  };
}

export const categoryInput = (value: unknown, field: string): PlanCategory => (value === undefined || value === null ? "SUBSCRIPTION" : oneOf(value, field, CATEGORIES));

// ---- checkout -----------------------------------------------------------------------------------

/** The deferred plan a checkout line is bought on, as the snapshot keeps it: the terms in the checkout's currency (presentTerms). */
export type LineDeferredPlan = { id: string; legacyId: string; name: string; groupName: string; terms: DeferredTerms };

type DeferredLine = { unitMinor: string; quantity: number; discountMinor: string; deferredPlan?: LineDeferredPlan };

const lineNet = (l: DeferredLine) => subtractMinor(multiplyMinor(BigInt(l.unitMinor), BigInt(l.quantity)), BigInt(l.discountMinor));

/** What checkout charges of a snapshot line, after its discounts: its deposit when it is on a deferred plan, else all of it. */
export const lineChargedNow = (l: DeferredLine): bigint => (l.deferredPlan ? checkoutChargeOf(l.deferredPlan.terms, lineNet(l), l.quantity) : lineNet(l));

/**
 * The balance a checkout leaves to pay later: the sum of its deferred lines' remaining balances, and the terms that say when (one checkout's deferred
 * lines share them: start.ts refuses others). Null when no line is on a deferred plan.
 */
export function deferredBalance(lines: readonly DeferredLine[]): { remainingMinor: bigint; terms: DeferredTerms } | null {
  const deferred = lines.filter((l) => l.deferredPlan);
  if (!deferred.length) return null;
  return {
    remainingMinor: sumMinor(deferred.map((l) => remainingBalanceOf(l.deferredPlan!.terms, lineNet(l), l.quantity))),
    terms: deferred[0]!.deferredPlan!.terms,
  };
}
