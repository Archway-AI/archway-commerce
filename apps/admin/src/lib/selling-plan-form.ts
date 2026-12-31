// The selling plan group form's logic: the three categories a plan can have, what each one asks the merchant for, the bodies
// POST/PATCH /selling-plan-groups take, and how a stored group reads back into the form. No React, fetch or next/* here, so a test can run all of it.
//
// A subscription plan bills on an interval. The two deferred categories take a deposit at checkout and collect the rest later, so they carry a
// checkout charge, a remaining-balance trigger and a fulfillment trigger instead of an interval.
import type { DeferredPlanView, SellingPlanView } from "./engine-types.ts";
import { inputToMinor, minorToInput } from "./format.ts";

export const PLAN_CATEGORIES = ["SUBSCRIPTION", "PRE_ORDER", "TRY_BEFORE_YOU_BUY"] as const;
export type PlanCategory = (typeof PLAN_CATEGORIES)[number];

export const CATEGORY_LABEL: Record<PlanCategory, string> = {
  SUBSCRIPTION: "Subscription",
  PRE_ORDER: "Pre-order",
  TRY_BEFORE_YOU_BUY: "Try before you buy",
};

/** The group's one option name, by category. A subscription group keeps the name it has always been created with. */
const OPTION_NAME: Record<PlanCategory, string> = {
  SUBSCRIPTION: "Delivery frequency",
  PRE_ORDER: "Delivery date",
  TRY_BEFORE_YOU_BUY: "Trial",
};

export const isDeferredCategory = (c: PlanCategory): c is "PRE_ORDER" | "TRY_BEFORE_YOU_BUY" => c !== "SUBSCRIPTION";

export type CheckoutChargeType = "PERCENTAGE" | "PRICE";
export type RemainingBalanceTrigger = "NO_REMAINING_BALANCE" | "EXACT_TIME" | "TIME_AFTER_CHECKOUT";
export type FulfillmentTrigger = "ASAP" | "EXACT_TIME" | "UNKNOWN";

/** Percentages travel as basis points: 10000 is the whole price. */
export const FULL_CHARGE_BASIS_POINTS = 10_000;
export const MAX_AFTER_DAYS = 365;

/**
 * What the form holds. The percentage and the fixed amount are separate fields so switching between them never reads one number as the other,
 * and the two dates are separate so a remaining-balance date is not lost when the fulfillment date changes.
 */
export type PlanForm = {
  category: PlanCategory;
  name: string;
  /** The plan's value for the group's option name. Blank falls back to the plan name, as the subscription form has always done. */
  option: string;
  /** Carried through an edit so saving a plan does not drop a description this form never shows. */
  description: string | null;
  interval: "WEEK" | "MONTH" | "YEAR";
  discountPercent: string;
  trialDays: string;
  depositKind: CheckoutChargeType;
  /** Per cent of the price taken at checkout, as typed ("25"). */
  depositPercent: string;
  /** Money taken at checkout per unit, in the major unit, as typed ("20.00"). */
  depositAmount: string;
  remainder: RemainingBalanceTrigger;
  /** A `type="date"` value ("2027-03-01"), read as the start of that day in UTC. */
  remainderDate: string;
  remainderDays: string;
  fulfillment: FulfillmentTrigger;
  fulfillmentDate: string;
};

export function blankPlan(category: PlanCategory): PlanForm {
  return {
    category,
    name: category === "SUBSCRIPTION" ? "Monthly delivery" : CATEGORY_LABEL[category],
    option: "",
    description: null,
    interval: "MONTH",
    discountPercent: category === "SUBSCRIPTION" ? "10" : "0",
    trialDays: "",
    depositKind: category === "TRY_BEFORE_YOU_BUY" ? "PRICE" : "PERCENTAGE",
    depositPercent: "25",
    depositAmount: "0",
    remainder: category === "TRY_BEFORE_YOU_BUY" ? "TIME_AFTER_CHECKOUT" : "EXACT_TIME",
    remainderDate: "",
    remainderDays: "14",
    fulfillment: category === "TRY_BEFORE_YOU_BUY" ? "ASAP" : "EXACT_TIME",
    fulfillmentDate: "",
  };
}

export type GroupForm = {
  name: string;
  appName: string;
  plan: PlanForm;
  /** Attached product UUIDs. Undefined on edit leaves existing product attachments untouched. */
  productIds?: string[];
  /** Attached variant UUIDs. Undefined on edit leaves existing variant attachments untouched. */
  variantIds?: string[];
};

export const blankGroup = (category: PlanCategory = "SUBSCRIPTION"): GroupForm => ({ name: "", appName: "", plan: blankPlan(category) });

// ---- days --------------------------------------------------------------------------------------------------------------

/** A `type="date"` value as the start of that day in UTC ("2027-03-01" -> "2027-03-01T00:00:00.000Z"), or null when it is not a real day. */
export function isoFromDay(day: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim());
  if (!m) return null;
  const [year, month, date] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(Date.UTC(year, month - 1, date));
  if (Number.isNaN(at.getTime()) || at.getUTCMonth() !== month - 1 || at.getUTCDate() !== date) return null;
  return at.toISOString();
}

/** The `type="date"` value for an instant the engine gave back. */
export const dayFromIso = (iso: string | null | undefined): string => (iso && iso.length >= 10 ? iso.slice(0, 10) : "");

// ---- the request body --------------------------------------------------------------------------------------------------

export type PlanBody = Record<string, unknown>;

/** `problem` is what the form says instead of sending; it names the one field to fix. */
export type Built<T> = { body: T } | { problem: string };

const wholeNumber = (raw: string) => {
  const text = raw.trim();
  return /^\d+$/.test(text) ? Number(text) : null;
};

/** The checkout charge, or what is wrong with it. A plan with no remaining balance charges the whole price, so its deposit is not asked for. */
function checkoutCharge(form: PlanForm, currency: string): Built<{ type: CheckoutChargeType; value: number }> {
  if (form.remainder === "NO_REMAINING_BALANCE") return { body: { type: "PERCENTAGE", value: FULL_CHARGE_BASIS_POINTS } };
  if (form.depositKind === "PERCENTAGE") {
    const percent = Number(form.depositPercent.trim());
    if (form.depositPercent.trim() === "" || !Number.isFinite(percent) || percent < 0 || percent > 100) {
      return { problem: "Enter a deposit between 0% and 100%." };
    }
    return { body: { type: "PERCENTAGE", value: Math.round(percent * 100) } };
  }
  const amount = form.depositAmount.trim();
  if (amount !== "" && !/^\d+(\.\d+)?$/.test(amount)) return { problem: "Enter a deposit amount such as 20.00." };
  const value = inputToMinor(amount === "" ? "0" : amount, currency);
  if (!Number.isFinite(value) || value < 0) return { problem: "Enter a deposit amount such as 20.00." };
  return { body: { type: "PRICE", value } };
}

/** `billing` and `delivery` for a deferred plan: exactly the keys the category uses, with the unused triggers' fields left out. */
function deferredBillingAndDelivery(form: PlanForm, currency: string): Built<{ billing: PlanBody; delivery: PlanBody }> {
  const charge = checkoutCharge(form, currency);
  if ("problem" in charge) return charge;
  const billing: PlanBody = { checkoutCharge: charge.body, remainingBalanceChargeTrigger: form.remainder };
  if (form.remainder === "EXACT_TIME") {
    const at = isoFromDay(form.remainderDate);
    if (!at) return { problem: "Choose the date the remaining balance is charged." };
    billing.remainingBalanceChargeExactTime = at;
  }
  if (form.remainder === "TIME_AFTER_CHECKOUT") {
    const days = wholeNumber(form.remainderDays);
    if (days === null || days < 1 || days > MAX_AFTER_DAYS) return { problem: `Enter a whole number of days between 1 and ${MAX_AFTER_DAYS}.` };
    billing.remainingBalanceChargeAfterDays = days;
  }
  const delivery: PlanBody = { fulfillmentTrigger: form.fulfillment };
  if (form.fulfillment === "EXACT_TIME") {
    const at = isoFromDay(form.fulfillmentDate);
    if (!at) return { problem: "Choose the date the order is fulfilled." };
    delivery.fulfillmentExactTime = at;
  }
  return { body: { billing, delivery } };
}

/** One entry of `plans[]`. `id` is set when the plan already exists, which is what keeps a PATCH from replacing it with a new one. */
export function planBody(form: PlanForm, currency: string, id?: string): Built<PlanBody> {
  const name = form.name.trim();
  if (!name) return { problem: "Enter a plan name." };
  const option = form.option.trim() || name;
  const body: PlanBody = { ...(id ? { id } : {}), name, ...(form.description ? { description: form.description } : {}), options: [option] };

  if (!isDeferredCategory(form.category)) {
    const percent = wholeNumber(form.discountPercent);
    const discounts = percent !== null && percent > 0 && percent <= 100;
    if (form.discountPercent.trim() !== "" && percent === null) return { problem: "Enter a discount between 0% and 100%." };
    const trialDays = wholeNumber(form.trialDays);
    if (form.trialDays.trim() !== "" && trialDays === null) return { problem: "Enter a whole number of trial days." };
    return {
      body: {
        ...body,
        billing: { interval: form.interval, intervalCount: 1 },
        adjustment: discounts ? { type: "percentage", value: percent } : { type: "none" },
        ...(trialDays ? { trialDays } : {}),
      },
    };
  }

  const deferred = deferredBillingAndDelivery(form, currency);
  if ("problem" in deferred) return deferred;
  return { body: { ...body, category: form.category, adjustment: { type: "none", value: 0 }, ...deferred.body } };
}

/** POST /selling-plan-groups. */
export function createBody(form: GroupForm, currency: string): Built<Record<string, unknown>> {
  const name = form.name.trim();
  if (!name) return { problem: "Enter a group name." };
  const plan = planBody(form.plan, currency);
  if ("problem" in plan) return plan;
  const productIds = form.productIds ? [...new Set(form.productIds.filter(Boolean))] : [];
  const variantIds = form.variantIds ? [...new Set(form.variantIds.filter(Boolean))] : [];
  return {
    body: {
      name,
      ...(form.appName.trim() ? { appName: form.appName.trim() } : {}),
      options: [OPTION_NAME[form.plan.category]],
      plans: [plan.body],
      ...(productIds.length > 0 ? { productIds } : {}),
      ...(variantIds.length > 0 ? { variantIds } : {}),
    },
  };
}

/** The group a PATCH is sent for: its id, the version the page read, and the plan being edited. */
export type GroupTarget = { id: string; version: number; planId: string };

/**
 * PATCH /selling-plan-groups/:id. The group's option names and its plans' option values have to travel together, and `plans` replaces the group's
 * plans, so this only ever edits a group with a single plan (see `editablePlan`). When `productIds` / `variantIds` are omitted, existing attachments
 * are preserved; when provided (including `[]`), they replace the attached set.
 */
export function updateBody(form: GroupForm, currency: string, target: GroupTarget): Built<Record<string, unknown>> {
  const name = form.name.trim();
  if (!name) return { problem: "Enter a group name." };
  const plan = planBody(form.plan, currency, target.planId);
  if ("problem" in plan) return plan;
  return {
    body: {
      name,
      appName: form.appName.trim() || null,
      options: [OPTION_NAME[form.plan.category]],
      plans: [plan.body],
      ...(form.productIds !== undefined ? { productIds: [...new Set(form.productIds.filter(Boolean))] } : {}),
      ...(form.variantIds !== undefined ? { variantIds: [...new Set(form.variantIds.filter(Boolean))] } : {}),
      expectedVersion: target.version,
    },
  };
}

// ---- reading a stored group back into the form ---------------------------------------------------------------------------

export const categoryOf = (plan: SellingPlanView): PlanCategory => plan.category ?? "SUBSCRIPTION";

export const isDeferredPlan = (plan: SellingPlanView): plan is DeferredPlanView => isDeferredCategory(categoryOf(plan));

export function planFormFrom(plan: SellingPlanView, currency: string): PlanForm {
  const category = categoryOf(plan);
  const form = { ...blankPlan(category), name: plan.name, option: plan.options[0] ?? "", description: plan.description };
  if (!isDeferredPlan(plan)) {
    return {
      ...form,
      interval: (["WEEK", "MONTH", "YEAR"] as const).find((i) => i === plan.billing.interval) ?? "MONTH",
      discountPercent: plan.adjustment.type === "percentage" ? String(plan.adjustment.value) : "0",
      trialDays: plan.trialDays ? String(plan.trialDays) : "",
    };
  }
  const { checkoutCharge: charge, remainingBalanceChargeTrigger, remainingBalanceChargeExactTime, remainingBalanceChargeAfterDays } = plan.billing;
  return {
    ...form,
    depositKind: charge.type,
    depositPercent: charge.type === "PERCENTAGE" ? String(charge.value / 100) : "25",
    depositAmount: charge.type === "PRICE" ? minorToInput(charge.value, currency) : "0",
    remainder: remainingBalanceChargeTrigger,
    remainderDate: dayFromIso(remainingBalanceChargeExactTime),
    remainderDays: remainingBalanceChargeAfterDays === null ? "14" : String(remainingBalanceChargeAfterDays),
    fulfillment: plan.delivery.fulfillmentTrigger,
    fulfillmentDate: dayFromIso(plan.delivery.fulfillmentExactTime),
  };
}

export const groupFormFrom = (
  group: { name: string; appName: string | null; productIds?: string[]; variantIds?: string[] },
  plan: SellingPlanView,
  currency: string,
): GroupForm => ({
  name: group.name,
  appName: group.appName ?? "",
  plan: planFormFrom(plan, currency),
  ...(group.productIds !== undefined ? { productIds: [...group.productIds] } : {}),
  ...(group.variantIds !== undefined ? { variantIds: [...group.variantIds] } : {}),
});

export function attachmentSummary(group: { productIds?: readonly string[]; variantIds?: readonly string[] }): string {
  const products = group.productIds?.length ?? 0;
  const variants = group.variantIds?.length ?? 0;
  if (products === 0 && variants === 0) return "No products attached";
  const parts: string[] = [];
  if (products > 0) parts.push(`${products} ${products === 1 ? "product" : "products"}`);
  if (variants > 0) parts.push(`${variants} ${variants === 1 ? "variant" : "variants"}`);
  return `Attached to ${parts.join(" and ")}`;
}

export function groupsForProduct<T extends { productIds?: readonly string[]; variantIds?: readonly string[] }>(
  groups: readonly T[],
  productId: string,
  variantIds: readonly string[] = [],
): { group: T; scope: "product" | "variants"; matchedVariantIds: string[] }[] {
  const variantSet = new Set(variantIds);
  const out: { group: T; scope: "product" | "variants"; matchedVariantIds: string[] }[] = [];
  for (const group of groups) {
    const direct = group.productIds?.includes(productId) ?? false;
    const matchedVariantIds = (group.variantIds ?? []).filter((vid) => variantSet.has(vid));
    if (direct || matchedVariantIds.length > 0) {
      out.push({ group, scope: direct ? "product" : "variants", matchedVariantIds });
    }
  }
  return out;
}

/**
 * The one plan this form may edit, or null. A PATCH that sends `plans` deletes every plan it does not list, and this form holds one plan, so a group
 * with several plans is read-only here rather than edited into a group with one.
 */
export const editablePlan = (group: { plans: SellingPlanView[] }): SellingPlanView | null => (group.plans.length === 1 ? group.plans[0]! : null);

// ---- what the group list says --------------------------------------------------------------------------------------------

const percentText = (basisPoints: number) => `${Number((basisPoints / 100).toFixed(2))}%`;

/** The deposit and what happens after it, for the group list: "25% deposit · balance Mar 1, 2027 · ships Mar 1, 2027". */
export function depositSummary(plan: DeferredPlanView, currency: string, day: (iso: string) => string): string {
  const { checkoutCharge: charge, remainingBalanceChargeTrigger: trigger } = plan.billing;
  const deposit = charge.type === "PERCENTAGE"
    ? charge.value >= FULL_CHARGE_BASIS_POINTS ? "Paid in full at checkout" : `${percentText(charge.value)} deposit`
    : charge.value === 0 ? "No deposit" : `${minorToInput(charge.value, currency)} ${currency} deposit`;
  const balance = trigger === "NO_REMAINING_BALANCE" ? null
    : trigger === "EXACT_TIME" ? `balance ${plan.billing.remainingBalanceChargeExactTime ? day(plan.billing.remainingBalanceChargeExactTime) : "on a date"}`
      : `balance ${plan.billing.remainingBalanceChargeAfterDays ?? 0} days after checkout`;
  const ships = plan.delivery.fulfillmentTrigger === "ASAP" ? "ships as soon as possible"
    : plan.delivery.fulfillmentTrigger === "EXACT_TIME" ? `ships ${plan.delivery.fulfillmentExactTime ? day(plan.delivery.fulfillmentExactTime) : "on a date"}`
      : "ship date unknown";
  return [deposit, balance, ships].filter((part): part is string => part !== null).join(" · ");
}

/** One line of the group list: the category, then the cadence of a subscription or the deposit terms of a deferred plan. */
export function planSummary(plan: SellingPlanView, currency: string, day: (iso: string) => string): string {
  if (isDeferredPlan(plan)) return `${CATEGORY_LABEL[categoryOf(plan)]} · ${depositSummary(plan, currency, day)}`;
  const discount = plan.adjustment.type === "percentage" && plan.adjustment.value > 0 ? ` · ${plan.adjustment.value}% off` : "";
  return `Subscription · every ${plan.billing.intervalCount} ${plan.billing.interval.toLowerCase()}${discount}`;
}
