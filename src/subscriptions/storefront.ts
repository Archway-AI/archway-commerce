// Selling plans in Shopify's Storefront API shape: Product.sellingPlanGroups, ProductVariant.sellingPlanAllocations and CartLine.sellingPlanAllocation.
// A shop's groups are read once per request (one statement, kept on the request's context) and every field answers from that list.
import { sql } from "drizzle-orm";
import { listConnection } from "../catalog/resolvers.ts";
import type { PageArgs } from "../catalog/resolvers.ts";
import type { Ctx } from "../context.ts";
import type { AdjustmentType, IntervalUnit } from "../db/schema.ts";
import { gid, money } from "../format.ts";
import { presentPlan } from "../markets/apply.ts";
import type { Presentment } from "../markets/store.ts";
import { subtractMinor } from "../money/money.ts";
import { checkoutChargeOf, checkoutChargePercent } from "./checkout.ts";
import { checkoutChargeOf as depositOf, percentOf, presentTerms } from "./deferred.ts";
import type { DeferredTerms } from "./deferred.ts";
import { adjustedUnit } from "./plans.ts";

/** A plan as the storefront reads it: the columns the answer needs, with the money exact. */
export type StorePlan = {
  id: string; legacyId: string; name: string; description: string | null; optionValues: string[]; position: number;
  billingInterval: IntervalUnit | null; billingIntervalCount: number | null; deliveryInterval: IntervalUnit | null; deliveryIntervalCount: number | null;
  adjustmentType: AdjustmentType; adjustmentValue: bigint; trialDays: number;
  /** A pre-order or try-before-you-buy plan's terms (db/0895); null on a subscription. */
  terms: DeferredTerms | null;
};
export type StoreGroup = { id: string; legacyId: string; name: string; appName: string | null; optionNames: string[]; plans: StorePlan[]; productIds: string[]; variantIds: string[] };

const cache = new WeakMap<Ctx, Promise<StoreGroup[]>>();

/** Every selling plan group of the shop, with plans and the products and variants it is offered on. One statement per request. */
export function storeGroups(ctx: Ctx): Promise<StoreGroup[]> {
  let hit = cache.get(ctx);
  if (!hit) cache.set(ctx, hit = (async () => {
    const { rows } = await ctx.db.execute<{ doc: Omit<StoreGroup, "plans"> & { plans: (Omit<StorePlan, "adjustmentValue"> & { adjustmentValue: string })[] } }>(sql`
      select jsonb_build_object('id', g.id, 'legacyId', g.legacy_id::text, 'name', g.name, 'appName', g.app_name, 'optionNames', g.option_names,
        'plans', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'legacyId', p.legacy_id::text, 'name', p.name, 'description', p.description,
            'optionValues', p.option_values, 'position', p.position, 'billingInterval', p.billing_interval, 'billingIntervalCount', p.billing_interval_count,
            'deliveryInterval', p.delivery_interval, 'deliveryIntervalCount', p.delivery_interval_count, 'adjustmentType', p.adjustment_type,
            'adjustmentValue', p.adjustment_value::text, 'trialDays', p.trial_days,
            'terms', case when p.category <> 'SUBSCRIPTION' then jsonb_build_object('category', p.category,
              'checkoutCharge', jsonb_build_object('type', p.checkout_charge_type, 'value', p.checkout_charge_value::text),
              'remainingBalanceChargeTrigger', p.remaining_balance_charge_trigger,
              'remainingBalanceChargeExactTime', to_char(p.remaining_balance_charge_exact_time at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
              'remainingBalanceChargeAfterDays', p.remaining_balance_charge_after_days, 'fulfillmentTrigger', p.fulfillment_trigger,
              'fulfillmentExactTime', to_char(p.fulfillment_exact_time at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) end) order by p.position, p.legacy_id)
          from base.cm__selling_plans p where p.org_id = g.org_id and p.group_id = g.id), '[]'::jsonb),
        'productIds', coalesce((select jsonb_agg(gp.product_id) from base.cm__selling_plan_group_products gp where gp.org_id = g.org_id and gp.group_id = g.id), '[]'::jsonb),
        'variantIds', coalesce((select jsonb_agg(gv.variant_id) from base.cm__selling_plan_group_variants gv where gv.org_id = g.org_id and gv.group_id = g.id), '[]'::jsonb)
      ) as doc
      from base.cm__selling_plan_groups g where g.org_id = ${ctx.orgId} order by g.legacy_id`);
    return rows.map(({ doc }) => ({ ...doc, plans: doc.plans.map((p) => ({ ...p, adjustmentValue: BigInt(p.adjustmentValue) })) }));
  })());
  return hit;
}

// ---- nodes --------------------------------------------------------------------------------------

const MONEY = (minor: bigint, currency: string) => ({ __typename: "MoneyV2", ...money(minor, currency) });

type PlanLike = Pick<StorePlan, "id" | "name" | "description" | "optionValues" | "billingInterval" | "billingIntervalCount" | "deliveryInterval" | "deliveryIntervalCount" | "adjustmentType" | "adjustmentValue" | "terms"> & { legacyId: string | bigint; trialDays?: number };
type GroupLike = { optionNames: string[]; name?: string };
type ShownPrice = { price: bigint; currency: string; presentment: Presentment | null };

function adjustmentValue(plan: PlanLike, currency: string) {
  switch (plan.adjustmentType) {
    case "percentage": return { __typename: "SellingPlanPercentagePriceAdjustment", adjustmentPercentage: Number(plan.adjustmentValue) };
    case "fixed_amount": return { __typename: "SellingPlanFixedAmountPriceAdjustment", adjustmentAmount: MONEY(plan.adjustmentValue, currency) };
    default: return { __typename: "SellingPlanFixedPriceAdjustment", price: MONEY(plan.adjustmentValue, currency) };
  }
}

/** A plan's fixed amounts in the market: its price adjustment, and a deferred plan's PRICE checkout charge. */
const presented = <T extends PlanLike>(plan: T, presentment: Presentment | null): T => {
  const p = presentPlan(plan, presentment);
  return p.terms ? { ...p, terms: presentTerms(p.terms, presentment) } : p;
};

/** A deferred plan's checkout charge: a percentage of the price (Shopify's percentage is out of 100; the plan keeps basis points), or an amount. */
const deferredCharge = (terms: DeferredTerms, currency: string) => ({
  __typename: "SellingPlanCheckoutCharge", type: terms.checkoutCharge.type,
  value: terms.checkoutCharge.type === "PERCENTAGE"
    ? { __typename: "SellingPlanCheckoutChargePercentageValue", percentage: percentOf(terms.checkoutCharge.value) }
    : MONEY(BigInt(terms.checkoutCharge.value), currency),
});

/**
 * Shopify's SellingPlan. The shopper pays the whole price at checkout (a percentage charge of 100), or nothing during a trial, then each renewal on its date.
 * A pre-order or try-before-you-buy plan does not recur: its checkout charge is its deposit, and it has no recurring policy to show (the Storefront
 * API's policies are recurring only, so they are null).
 */
export function sellingPlanNode(plan: PlanLike, group: GroupLike, currency: string) {
  if (plan.terms) {
    return {
      __typename: "SellingPlan", id: gid("SellingPlan", plan.legacyId), name: plan.name, description: plan.description,
      options: group.optionNames.map((name, i) => ({ __typename: "SellingPlanOption", name, value: plan.optionValues[i] ?? null })),
      recurringDeliveries: false, billingPolicy: null, deliveryPolicy: null,
      priceAdjustments: plan.adjustmentType === "none" ? [] : [{ __typename: "SellingPlanPriceAdjustment", orderCount: null, adjustmentValue: adjustmentValue(plan, currency) }],
      checkoutCharge: deferredCharge(plan.terms, currency), metafields: [],
    };
  }
  return {
    __typename: "SellingPlan",
    id: gid("SellingPlan", plan.legacyId),
    name: plan.name,
    description: plan.description,
    options: group.optionNames.map((name, i) => ({ __typename: "SellingPlanOption", name, value: plan.optionValues[i] ?? null })),
    recurringDeliveries: true,
    billingPolicy: { __typename: "SellingPlanRecurringBillingPolicy", interval: plan.billingInterval, intervalCount: plan.billingIntervalCount },
    deliveryPolicy: { __typename: "SellingPlanRecurringDeliveryPolicy", interval: plan.deliveryInterval, intervalCount: plan.deliveryIntervalCount },
    priceAdjustments: plan.adjustmentType === "none" ? [] : [{ __typename: "SellingPlanPriceAdjustment", orderCount: null, adjustmentValue: adjustmentValue(plan, currency) }],
    checkoutCharge: { __typename: "SellingPlanCheckoutCharge", type: "PERCENTAGE", value: { __typename: "SellingPlanCheckoutChargePercentageValue", percentage: checkoutChargePercent(plan) } },
    metafields: [],
  };
}

/**
 * Shopify's SellingPlanAllocation applies a shop plan to a variant's market price. `chargedMinor`, when given, is the
 * price per delivery a cart priced (a scheduled sale already in it): what checkout charges, so what the plan quotes.
 */
export function allocationNode(shopPlan: PlanLike, group: GroupLike, shown: ShownPrice, chargedMinor?: bigint) {
  const { price: unitMinor, currency, presentment } = shown;
  const plan = presented(shopPlan, presentment);
  const price = chargedMinor ?? adjustedUnit(plan, unitMinor);
  const charge = plan.terms ? depositOf(plan.terms, price, 1) : checkoutChargeOf(plan, price);
  return {
    __typename: "SellingPlanAllocation",
    sellingPlan: sellingPlanNode(plan, group, currency),
    priceAdjustments: [{ __typename: "SellingPlanAllocationPriceAdjustment", compareAtPrice: MONEY(unitMinor, currency), perDeliveryPrice: MONEY(price, currency), price: MONEY(price, currency), unitPrice: null }],
    checkoutChargeAmount: MONEY(charge, currency),
    remainingBalanceChargeAmount: MONEY(subtractMinor(price, charge), currency),
    legacyId: String(plan.legacyId),
  };
}

const groupNode = (g: StoreGroup, currency: string, presentment: Presentment | null) => ({
  __typename: "SellingPlanGroup",
  legacyId: g.legacyId,
  appName: g.appName,
  name: g.name,
  options: g.optionNames.map((name, i) => ({ __typename: "SellingPlanGroupOption", name, values: [...new Set(g.plans.map((p) => p.optionValues[i]).filter((v): v is string => v !== undefined))] })),
  sellingPlans: (args: PageArgs) => listConnection("SellingPlan", g.plans, args, (p) => sellingPlanNode(presented(p, presentment), g, currency)),
});

// ---- resolvers ----------------------------------------------------------------------------------

type ProductLike = { id: string; variants: { id: string }[] };
type VariantLike = { id: string; ownerId: string };

/** Product.sellingPlanGroups: the groups offered on the product or on any of its variants. */
export async function productSellingPlanGroups(ctx: Ctx, product: ProductLike, args: PageArgs, currency: string, presentment: Presentment | null) {
  const variantIds = new Set(product.variants.map((v) => v.id));
  const groups = (await storeGroups(ctx)).filter((g) => g.productIds.includes(product.id) || g.variantIds.some((id) => variantIds.has(id)));
  return listConnection("SellingPlanGroup", groups, args, (g) => groupNode(g, currency, presentment));
}

/** ProductVariant.sellingPlanAllocations: one allocation for each plan of each group offered on the variant (or on its product). */
export async function variantSellingPlanAllocations(ctx: Ctx, variant: VariantLike, args: PageArgs, shown: ShownPrice) {
  const allocations = (await storeGroups(ctx))
    .filter((g) => g.variantIds.includes(variant.id) || g.productIds.includes(variant.ownerId))
    .flatMap((g) => g.plans.map((p) => allocationNode(p, g, shown)));
  return listConnection("SellingPlanAllocation", allocations, args);
}
