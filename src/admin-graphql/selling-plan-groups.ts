// Selling plan groups in the Admin GraphQL API (SUB-APP-OWNERSHIP2): Shopify's sellingPlanGroup(s) queries and sellingPlanGroup* mutations, over the
// governed cm.selling_plan_group.create|update|delete actions (src/subscriptions/plans.ts). No second write path: every mutation is one governed run.
//
// Ownership (db/0807 app_id) is never an input here. A group an app makes is the app's (plans.ts groupOwner), so every contract a checkout of its plans
// makes is the app's too (contract-create.ts); a group a person makes is the shop's. An app changes and deletes only its own groups: refused before
// governance stores a request (mutations.ts runGoverned, ownership.ts ownsSellingPlanGroup) and again by the action under the group's lock.
// Shopify's `appId` input and field are the app's own label for the group (Archway's app_name, the webhook's app_id), not the owner.
//
// What Archway's groups hold: a name, a label, option names, plans and the products and variants they are offered on. A plan bills and delivers on
// one recurring interval, or (a PRE_ORDER or TRY_BEFORE_YOU_BUY plan, db/0895) has fixed billing and delivery policies: a checkout charge, when the
// remaining balance is charged and when the line is fulfilled. A plan has at most one fixed pricing policy. Inputs Archway cannot store are refused
// with INVALID, never dropped.
import { and, eq, inArray, or } from "drizzle-orm";
import { products, sellingPlanGroups, variants } from "../db/schema.ts";
import { canonicalJson } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { iso, money } from "../format.ts";
import { minorAsNumber } from "../money/money.ts";
import { userError, WriteError } from "../admin/input.ts";
import { MAX_PERCENT_BP, percentOf, termsOf, termsView } from "../subscriptions/deferred.ts";
import type { DeferredTerms } from "../subscriptions/deferred.ts";
import { groupInput, readGroups } from "../subscriptions/plans.ts";
import type { Group, PlanRow } from "../subscriptions/plans.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { once } from "./context.ts";
import { adminGid, parseMoneyToMinor, parseTypedGid } from "./gids.ts";
import { catalogSnapshot } from "./catalog-lifecycle.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import type { GenericUserError } from "./mutations.ts";
import { checkInputSize, paginate } from "./paging.ts";
import type { PageArgs } from "./paging.ts";
import { findProductByGid, findVariantByGid, loadShopRow, productNode, variantNode } from "./queries.ts";
import { evalSearch, matchDate, matchId, matchText, parseSearchQuery } from "./search.ts";

type ProductRow = typeof products.$inferSelect;
type VariantRow = typeof variants.$inferSelect;

/** The SellingPlanGroupUserErrorCode values Archway answers with; any other code a governed run gives is shown as INVALID. */
const GROUP_CODES = new Set([
  "INVALID", "BLANK", "NOT_FOUND", "TOO_LONG", "TAKEN", "GROUP_DOES_NOT_EXIST", "PLAN_DOES_NOT_EXIST", "PLAN_ID_MUST_BE_SPECIFIED_TO_UPDATE",
  "PRODUCT_DOES_NOT_EXIST", "PRODUCT_VARIANT_DOES_NOT_EXIST", "RESOURCE_LIST_IS_EMPTY", "SELLING_PLAN_COUNT_UPPER_BOUND", "SELLING_PLAN_COUNT_LOWER_BOUND",
  "SELLING_PLAN_BILLING_POLICY_MISSING", "SELLING_PLAN_DELIVERY_POLICY_MISSING", "SELLING_PLAN_DUPLICATE_NAME", "SELLING_PLAN_DUPLICATE_OPTIONS",
  "SELLING_PLAN_ANCHORS_NOT_ALLOWED", "SELLING_PLAN_FIXED_PRICING_POLICIES_LIMIT", "SELLING_PLAN_PRICING_POLICIES_LIMIT",
  "BILLING_AND_DELIVERY_POLICY_TYPES_MUST_BE_THE_SAME", "PRICING_POLICY_ADJUSTMENT_VALUE_AND_TYPE_MUST_MATCH", "ONLY_NEED_ONE_PRICING_POLICY_VALUE",
  "INVALID_INPUT", "PENDING_APPROVAL", "GOVERNANCE_DENIED",
]);
const clamp = (errors: GenericUserError[]) => errors.map((e) => ({ ...e, code: GROUP_CODES.has(e.code) ? e.code : "INVALID" }));
const error = (field: string[] | null, message: string, code = "INVALID"): GenericUserError => ({ field, message, code });
/** Shopify's limits on a group's plans (plans.ts MAX_PLANS) and on the ids one add or remove names. */
const MAX_PLANS = 31;
const MAX_IDS = 250;

const CURRENCY = "selling-plan-currency";
const shopCurrency = (ctx: AdminGraphqlCtx) => once(ctx, CURRENCY, async () => (await loadShopRow(ctx))?.currency.trim() ?? "USD");

// ---- reads --------------------------------------------------------------------------------------

const loadGroups = (ctx: AdminGraphqlCtx) => once(ctx, "selling-plan-groups", () => readGroups(ctx.db, ctx.orgId));

export async function findGroup(ctx: AdminGraphqlCtx, rawId: string): Promise<Group | null> {
  const parsed = parseTypedGid(rawId, "SellingPlanGroup");
  if (!parsed) return null;
  const all = await loadGroups(ctx);
  return all.find((g) => (parsed.kind === "legacy" ? g.group.legacyId === parsed.legacyId : g.group.id === parsed.id)) ?? null;
}

const loadProducts = (ctx: AdminGraphqlCtx, ids: readonly string[]) => once(ctx, `spg-products:${[...ids].sort().join(",")}`, async () =>
  ids.length ? ctx.db.select().from(products).where(and(eq(products.orgId, ctx.orgId), inArray(products.id, [...ids]))).orderBy(products.legacyId) : [] as ProductRow[]);
const loadVariants = (ctx: AdminGraphqlCtx, ids: readonly string[]) => once(ctx, `spg-variants:${[...ids].sort().join(",")}`, async () =>
  ids.length ? ctx.db.select().from(variants).where(and(eq(variants.orgId, ctx.orgId), inArray(variants.id, [...ids]))).orderBy(variants.legacyId) : [] as VariantRow[]);

function planNode(ctx: AdminGraphqlCtx, g: Group, p: PlanRow) {
  const createdAt = iso(g.group.createdAt);
  const recurring = { interval: p.billingInterval, intervalCount: p.billingIntervalCount, anchors: [], createdAt };
  const pricing = async () => {
    if (p.adjustmentType === "none") return [];
    const adjustmentValue = p.adjustmentType === "percentage"
      ? { __typename: "SellingPlanPricingPolicyPercentageValue", percentage: minorAsNumber(p.adjustmentValue) }
      : { __typename: "MoneyV2", ...money(p.adjustmentValue, await shopCurrency(ctx)) };
    return [{ __typename: "SellingPlanFixedPricingPolicy", adjustmentType: p.adjustmentType.toUpperCase(), adjustmentValue, createdAt }];
  };
  const terms = termsOf(p);
  if (terms) {
    return {
      __typename: "SellingPlan",
      id: adminGid("SellingPlan", p.legacyId), name: p.name, description: p.description, options: p.optionValues, position: p.position,
      category: terms.category, createdAt, ...fixedPolicies(ctx, terms, createdAt), pricingPolicies: pricing,
    };
  }
  return {
    __typename: "SellingPlan",
    id: adminGid("SellingPlan", p.legacyId), name: p.name, description: p.description, options: p.optionValues, position: p.position,
    category: "SUBSCRIPTION", createdAt,
    billingPolicy: { __typename: "SellingPlanRecurringBillingPolicy", ...recurring, minCycles: null, maxCycles: null },
    deliveryPolicy: {
      __typename: "SellingPlanRecurringDeliveryPolicy", ...recurring, interval: p.deliveryInterval, intervalCount: p.deliveryIntervalCount,
      cutoff: null, intent: "FULFILLMENT_BEGIN", preAnchorBehavior: "ASAP",
    },
    pricingPolicies: pricing,
  };
}

/** Shopify's remainingBalanceChargeTimeAfterCheckout is an ISO 8601 duration; Archway's plans count whole days. */
const daysDuration = (days: number) => `P${days}D`;
const durationDays = (value: unknown): number | null => {
  const m = typeof value === "string" ? /^P(\d{1,3})D$/.exec(value) : null;
  return m ? Number(m[1]) : null;
};
const gqlTime = (value: string | null) => (value ? iso(new Date(value)) : null);

/** A pre-order or try-before-you-buy plan's SellingPlanFixedBillingPolicy and SellingPlanFixedDeliveryPolicy. */
function fixedPolicies(ctx: AdminGraphqlCtx, t: DeferredTerms, createdAt: string) {
  const value = async () => t.checkoutCharge.type === "PERCENTAGE"
    ? { __typename: "SellingPlanCheckoutChargePercentageValue", percentage: percentOf(t.checkoutCharge.value) }
    : { __typename: "MoneyV2", ...money(BigInt(t.checkoutCharge.value), await shopCurrency(ctx)) };
  return {
    billingPolicy: {
      __typename: "SellingPlanFixedBillingPolicy", createdAt, checkoutCharge: { type: t.checkoutCharge.type, value },
      remainingBalanceChargeTrigger: t.remainingBalanceChargeTrigger, remainingBalanceChargeExactTime: gqlTime(t.remainingBalanceChargeExactTime),
      remainingBalanceChargeTimeAfterCheckout: t.remainingBalanceChargeAfterDays === null ? null : daysDuration(t.remainingBalanceChargeAfterDays),
    },
    deliveryPolicy: {
      __typename: "SellingPlanFixedDeliveryPolicy", fulfillmentTrigger: t.fulfillmentTrigger, fulfillmentExactTime: gqlTime(t.fulfillmentExactTime),
      anchors: [], cutoff: null, intent: "FULFILLMENT_BEGIN", preAnchorBehavior: "ASAP",
    },
  };
}

/** The variants a group is offered on: its own, and every variant of a product it is offered on. */
async function offeredVariants(ctx: AdminGraphqlCtx, g: Group, productId?: string): Promise<VariantRow[]> {
  const direct = await loadVariants(ctx, g.variantIds);
  const byProduct = g.productIds.length ? await once(ctx, `spg-product-variants:${g.group.id}`, () =>
    ctx.db.select().from(variants).where(and(eq(variants.orgId, ctx.orgId), inArray(variants.productId, g.productIds))).orderBy(variants.legacyId)) : [];
  const seen = new Set<string>();
  const all = [...direct, ...byProduct].filter((v) => !seen.has(v.id) && (seen.add(v.id), true)).sort((a, b) => (a.legacyId < b.legacyId ? -1 : 1));
  return productId === undefined ? all : all.filter((v) => v.productId === productId);
}

/** A product id argument (`appliesToProduct(productId:)`): its uuid, or a uuid no product has. */
async function productIdOf(ctx: AdminGraphqlCtx, raw: string | null | undefined): Promise<string | undefined> {
  if (raw == null) return undefined;
  return (await findProductByGid(ctx, raw))?.id ?? "00000000-0000-0000-0000-000000000000";
}

export function planGroupFields(ctx: AdminGraphqlCtx, productId: string, variantId?: string) {
  const matching = async () => (await loadGroups(ctx)).filter((g) =>
    g.productIds.includes(productId) || (variantId !== undefined && g.variantIds.includes(variantId)));
  return {
    sellingPlanGroups: async (args: PageArgs) =>
      paginate("SellingPlanGroup", await matching(), (g) => String(g.group.legacyId), args, (g) => groupNode(ctx, g)),
    sellingPlanGroupsCount: async () => ({ count: (await matching()).length, precision: "EXACT" }),
  };
}

export function groupNode(ctx: AdminGraphqlCtx, g: Group) {
  const variantNodes = async (list: VariantRow[]) => {
    const owners = new Map((await loadProducts(ctx, [...new Set(list.map((v) => v.productId))])).map((p) => [p.id, p]));
    return list.flatMap((v) => (owners.has(v.productId) ? [{ v, p: owners.get(v.productId)! }] : []));
  };
  return {
    __typename: "SellingPlanGroup",
    id: adminGid("SellingPlanGroup", g.group.legacyId),
    appId: g.group.appName,
    name: g.group.name,
    merchantCode: g.group.name,
    summary: g.plans.map((plan) => plan.name).join(", ") || null,
    options: g.group.optionNames,
    createdAt: iso(g.group.createdAt),
    sellingPlans: (args: PageArgs) => paginate("SellingPlan", g.plans, (p) => String(p.legacyId), args, (p) => planNode(ctx, g, p)),
    products: async (args: PageArgs) => paginate("Product", await loadProducts(ctx, g.productIds), (p) => String(p.legacyId), args, (p) => productNode(ctx, p)),
    productsCount: () => ({ count: g.productIds.length, precision: "EXACT" }),
    productVariants: async (args: PageArgs & { productId?: string | null }) => {
      const list = await variantNodes(await offeredVariants(ctx, g, await productIdOf(ctx, args.productId)));
      return paginate("ProductVariant", list, (x) => String(x.v.legacyId), args, (x) => variantNode(ctx, x.v, x.p));
    },
    productVariantsCount: async (args: { productId?: string | null }) =>
      ({ count: (await offeredVariants(ctx, g, await productIdOf(ctx, args.productId))).length, precision: "EXACT" }),
    appliesToProduct: async ({ productId }: { productId: string }) => g.productIds.includes((await productIdOf(ctx, productId))!),
    appliesToProductVariant: async ({ productVariantId }: { productVariantId: string }) => {
      const v = await findVariantByGid(ctx, productVariantId);
      return Boolean(v && (g.variantIds.includes(v.id) || g.productIds.includes(v.productId)));
    },
    appliesToProductVariants: async ({ productId }: { productId: string }) => (await offeredVariants(ctx, g, await productIdOf(ctx, productId))).length > 0,
  };
}

type GroupSearchArgs = PageArgs & { query?: string | null; sortKey?: string | null };

function searchGroups(rows: Group[], args: GroupSearchArgs): Group[] {
  const expr = parseSearchQuery(args.query);
  const found = rows.filter((g) => evalSearch(expr, g, (item, field, op, value, prefix) => {
    if (field === "id") return matchId(item.group.legacyId, item.group.id, value, "SellingPlanGroup");
    if (field === "name") return matchText(item.group.name, value, prefix);
    if (field === "app_id") return matchText(item.group.appName, value, prefix, true);
    if (field === "created_at") return matchDate(item.group.createdAt, op, value);
    if (field === "updated_at") return matchDate(item.group.updatedAt, op, value);
    return false;
  }, (item, value, prefix) => matchText(item.group.name, value, prefix)));
  const by: Record<string, (a: Group, b: Group) => number> = {
    NAME: (a, b) => a.group.name.localeCompare(b.group.name),
    CREATED_AT: (a, b) => a.group.createdAt.getTime() - b.group.createdAt.getTime(),
    UPDATED_AT: (a, b) => a.group.updatedAt.getTime() - b.group.updatedAt.getTime(),
  };
  const sort = args.sortKey ? by[args.sortKey] : undefined;
  return sort ? found.sort((a, b) => sort(a, b) || (a.group.legacyId < b.group.legacyId ? -1 : 1)) : found;
}

export const sellingPlanGroupQueryResolvers: Record<string, (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown> = {
  sellingPlanGroup: async (_p, { id }: { id: string }, ctx) => {
    const g = await findGroup(ctx, id);
    return g ? groupNode(ctx, g) : null;
  },
  sellingPlanGroups: async (_p, args: GroupSearchArgs, ctx) =>
    paginate("SellingPlanGroup", searchGroups(await loadGroups(ctx), args), (g) => String(g.group.legacyId), args, (g) => groupNode(ctx, g)),
};

// ---- input --------------------------------------------------------------------------------------

type Raw = Record<string, any>;
/** A plan as cm.selling_plan_group.* reads it (plans.ts planInput). */
type PlanBody = {
  id?: string; name: unknown; description?: unknown; options: unknown; category?: string; billing: Raw; delivery?: Raw;
  adjustment: { type: string; value: number }; trialDays?: number;
};

const planBodyOf = (p: PlanRow): PlanBody => {
  const terms = termsOf(p);
  return {
    id: p.id, name: p.name, description: p.description, options: p.optionValues, trialDays: p.trialDays,
    ...(terms ? { category: terms.category, ...termsView(terms) } : { billing: { interval: p.billingInterval, intervalCount: p.billingIntervalCount } }),
    adjustment: { type: p.adjustmentType, value: minorAsNumber(p.adjustmentValue) },
  };
};

const DEFERRED = new Set(["PRE_ORDER", "TRY_BEFORE_YOU_BUY"]);

/**
 * Reads a PRE_ORDER or TRY_BEFORE_YOU_BUY plan's fixed policies over `plan` (on an update, the plan's terms as they are). What fits together is
 * checked once, by the action (deferred.ts termsInput).
 */
function fixedInputOf(raw: Raw, at: string[], plan: PlanBody, currency: string, errors: GenericUserError[]) {
  const billing = raw.billingPolicy;
  const delivery = raw.deliveryPolicy;
  if (billing?.recurring != null || delivery?.recurring != null) {
    errors.push(error([...at, billing?.recurring != null ? "billingPolicy" : "deliveryPolicy"], "A pre-order or try-before-you-buy plan has fixed policies, not recurring ones", "INVALID_INPUT"));
  }
  if (!plan.delivery && !billing?.fixed) errors.push(error([...at, "billingPolicy"], "A selling plan needs a billing policy", "SELLING_PLAN_BILLING_POLICY_MISSING"));
  if (!plan.delivery && !delivery?.fixed) errors.push(error([...at, "deliveryPolicy"], "A selling plan needs a delivery policy", "SELLING_PLAN_DELIVERY_POLICY_MISSING"));
  if (raw.billingPolicy?.fixed) {
    const f: Raw = raw.billingPolicy.fixed;
    const next: Raw = { ...(plan.delivery ? plan.billing : {}) };
    if (f.remainingBalanceChargeTrigger !== undefined) {
      if (f.remainingBalanceChargeTrigger === "ON_FULFILLMENT") errors.push(error([...at, "billingPolicy", "fixed", "remainingBalanceChargeTrigger"], "Archway charges the remaining balance at an exact time or some days after checkout"));
      next.remainingBalanceChargeTrigger = f.remainingBalanceChargeTrigger;
      next.remainingBalanceChargeExactTime = null;
      next.remainingBalanceChargeAfterDays = null;
    }
    if (f.remainingBalanceChargeExactTime != null) next.remainingBalanceChargeExactTime = f.remainingBalanceChargeExactTime;
    if (f.remainingBalanceChargeTimeAfterCheckout != null) {
      const days = durationDays(f.remainingBalanceChargeTimeAfterCheckout);
      if (days === null) errors.push(error([...at, "billingPolicy", "fixed", "remainingBalanceChargeTimeAfterCheckout"], "Give a whole number of days, as an ISO 8601 duration (P14D)"));
      next.remainingBalanceChargeAfterDays = days;
    }
    if (f.checkoutCharge != null) {
      const c: Raw = f.checkoutCharge;
      const value: Raw = c.value ?? {};
      const field = [...at, "billingPolicy", "fixed", "checkoutCharge", "value"];
      if (value.percentage != null && value.fixedValue != null) errors.push(error(field, "Give a percentage or a fixed value, not both"));
      else if (c.type === "PERCENTAGE") {
        const bp = typeof value.percentage === "number" ? value.percentage * 100 : NaN;
        if (!Number.isInteger(bp) || bp < 0 || bp > MAX_PERCENT_BP) errors.push(error(field, "A checkout charge percentage is from 0 to 100, in hundredths"));
        else next.checkoutCharge = { type: "PERCENTAGE", value: bp };
      } else if (c.type === "PRICE") {
        const minor = parseMoneyToMinor(value.fixedValue, currency);
        if (minor === null || minor < 0n || minor > 2_000_000_000n) errors.push(error(field, `A fixed value is an amount in ${currency}`));
        else next.checkoutCharge = { type: "PRICE", value: minorAsNumber(minor) };
      } else errors.push(error([...at, "billingPolicy", "fixed", "checkoutCharge", "type"], "A checkout charge needs a type"));
    }
    plan.billing = next;
  }
  if (raw.deliveryPolicy?.fixed) {
    const f: Raw = raw.deliveryPolicy.fixed;
    const where = [...at, "deliveryPolicy", "fixed"];
    if (f.anchors?.length) errors.push(error([...where, "anchors"], "Archway selling plans have no anchors", "SELLING_PLAN_ANCHORS_NOT_ALLOWED"));
    if (f.cutoff != null) errors.push(error([...where, "cutoff"], "Archway selling plans have no delivery cutoff"));
    if (f.preAnchorBehavior != null && f.preAnchorBehavior !== "ASAP") errors.push(error([...where, "preAnchorBehavior"], "Archway selling plans have no anchors"));
    if (f.fulfillmentTrigger === "ANCHOR") errors.push(error([...where, "fulfillmentTrigger"], "Archway selling plans have no anchors", "SELLING_PLAN_ANCHORS_NOT_ALLOWED"));
    const next: Raw = { ...(plan.delivery ?? {}) };
    if (f.fulfillmentTrigger !== undefined) {
      next.fulfillmentTrigger = f.fulfillmentTrigger;
      next.fulfillmentExactTime = null;
    }
    if (f.fulfillmentExactTime != null) next.fulfillmentExactTime = f.fulfillmentExactTime;
    plan.delivery = next;
  }
}

/** Reads Shopify's SellingPlanInput over `base` (an existing plan, for an update). Refusals go to `errors`. */
function planInputOf(raw: Raw, at: string[], base: PlanBody | undefined, currency: string, errors: GenericUserError[]): PlanBody | null {
  const before = errors.length;
  for (const key of ["metafields", "inventoryPolicy"] as const) if (raw[key] != null) errors.push(error([...at, key], `Archway selling plans have no ${key}`));
  if (raw.position != null) errors.push(error([...at, "position"], "Archway orders a group's plans as they are given and stores no position"));
  const category: string = raw.category ?? base?.category ?? "SUBSCRIPTION";
  if (category === "OTHER") errors.push(error([...at, "category"], "Archway selling plans are subscriptions, pre-orders or try-before-you-buy"));
  else if (base && category !== (base.category ?? "SUBSCRIPTION")) errors.push(error([...at, "category"], "A selling plan's category cannot change: make a new plan"));
  const deferred = DEFERRED.has(category);
  const plan: PlanBody = base ? { ...base, billing: { ...base.billing }, adjustment: { ...base.adjustment } }
    : { name: raw.name, options: [], billing: deferred ? {} : { interval: undefined, intervalCount: undefined }, adjustment: { type: "none", value: 0 } };
  if (deferred) {
    plan.category = category;
    if (base) plan.delivery = { ...base.delivery };
  }
  if (raw.name !== undefined) plan.name = raw.name;
  if (raw.description !== undefined) plan.description = raw.description;
  if (raw.options !== undefined) plan.options = raw.options ?? [];
  if (!base && (typeof plan.name !== "string" || !plan.name.trim())) errors.push(error([...at, "name"], "Name can't be blank", "BLANK"));

  if (deferred) fixedInputOf(raw, at, plan, currency, errors);
  else readRecurring(raw, at, plan, base, errors);
  readPricing(raw, at, plan, currency, errors);
  return errors.length === before ? plan : null;
}

function readRecurring(raw: Raw, at: string[], plan: PlanBody, base: PlanBody | undefined, errors: GenericUserError[]) {
  const billing = raw.billingPolicy;
  const delivery = raw.deliveryPolicy;
  if (billing?.fixed != null || delivery?.fixed != null) errors.push(error([...at, billing?.fixed != null ? "billingPolicy" : "deliveryPolicy"], "A subscription bills and delivers on a recurring interval: fixed policies are for a PRE_ORDER or TRY_BEFORE_YOU_BUY plan", "INVALID_INPUT"));
  if (billing?.recurring) {
    const r = billing.recurring;
    if (r.anchors?.length) errors.push(error([...at, "billingPolicy", "recurring", "anchors"], "Archway selling plans have no anchors", "SELLING_PLAN_ANCHORS_NOT_ALLOWED"));
    if (r.minCycles != null || r.maxCycles != null) errors.push(error([...at, "billingPolicy", "recurring"], "Archway selling plans have no minimum or maximum cycles"));
    plan.billing = { interval: r.interval ?? plan.billing.interval, intervalCount: r.intervalCount ?? plan.billing.intervalCount ?? 1 };
  } else if (!base) errors.push(error([...at, "billingPolicy"], "A selling plan needs a recurring billing policy", "SELLING_PLAN_BILLING_POLICY_MISSING"));
  if (delivery?.recurring) {
    const r = delivery.recurring;
    if (r.anchors?.length) errors.push(error([...at, "deliveryPolicy", "recurring", "anchors"], "Archway selling plans have no anchors", "SELLING_PLAN_ANCHORS_NOT_ALLOWED"));
    if (r.cutoff != null) errors.push(error([...at, "deliveryPolicy", "recurring", "cutoff"], "Archway selling plans have no delivery cutoff"));
    if (r.intent != null && r.intent !== "FULFILLMENT_BEGIN") errors.push(error([...at, "deliveryPolicy", "recurring", "intent"], "Archway fulfills each delivery when it is billed"));
    if (r.preAnchorBehavior != null && r.preAnchorBehavior !== "ASAP") errors.push(error([...at, "deliveryPolicy", "recurring", "preAnchorBehavior"], "Archway selling plans have no anchors"));
    const interval = r.interval ?? plan.billing.interval;
    const count = r.intervalCount ?? 1;
    if (interval !== plan.billing.interval || count !== plan.billing.intervalCount) {
      errors.push(error([...at, "deliveryPolicy"], "Archway delivers once for each billing: the delivery policy must match the billing policy", "BILLING_AND_DELIVERY_POLICY_TYPES_MUST_BE_THE_SAME"));
    }
  } else if (!base) errors.push(error([...at, "deliveryPolicy"], "A selling plan needs a recurring delivery policy", "SELLING_PLAN_DELIVERY_POLICY_MISSING"));
}

function readPricing(raw: Raw, at: string[], plan: PlanBody, currency: string, errors: GenericUserError[]) {
  if (raw.pricingPolicies !== undefined) {
    const policies: Raw[] = raw.pricingPolicies ?? [];
    if (policies.length > 1) errors.push(error([...at, "pricingPolicies"], "Archway selling plans have at most one pricing policy", "SELLING_PLAN_FIXED_PRICING_POLICIES_LIMIT"));
    else if (!policies.length) plan.adjustment = { type: "none", value: 0 };
    else if (policies[0].recurring != null) errors.push(error([...at, "pricingPolicies", "0", "recurring"], "Archway selling plans have no recurring pricing policies", "SELLING_PLAN_PRICING_POLICIES_LIMIT"));
    else {
      const f: Raw = policies[0].fixed ?? {};
      const value: Raw = f.adjustmentValue ?? {};
      const field = [...at, "pricingPolicies", "0", "fixed", "adjustmentValue"];
      if (value.percentage != null && value.fixedValue != null) errors.push(error(field, "Give a percentage or a fixed value, not both", "ONLY_NEED_ONE_PRICING_POLICY_VALUE"));
      else if (f.adjustmentType === "PERCENTAGE") {
        const pct = value.percentage;
        if (typeof pct !== "number" || !Number.isInteger(pct) || pct < 0 || pct > 100) errors.push(error(field, "Archway takes a whole percentage from 0 to 100", "PRICING_POLICY_ADJUSTMENT_VALUE_AND_TYPE_MUST_MATCH"));
        else plan.adjustment = { type: "percentage", value: pct };
      } else if (f.adjustmentType === "FIXED_AMOUNT" || f.adjustmentType === "PRICE") {
        const minor = parseMoneyToMinor(value.fixedValue, currency);
        if (minor === null || minor < 0n || minor > 2_000_000_000n) errors.push(error(field, `A fixed value is an amount in ${currency}`, "PRICING_POLICY_ADJUSTMENT_VALUE_AND_TYPE_MUST_MATCH"));
        else plan.adjustment = { type: f.adjustmentType === "PRICE" ? "price" : "fixed_amount", value: minorAsNumber(minor) };
      } else errors.push(error([...at, "pricingPolicies", "0", "fixed", "adjustmentType"], "A pricing policy needs an adjustment type", "PRICING_POLICY_ADJUSTMENT_VALUE_AND_TYPE_MUST_MATCH"));
    }
  }
}

/** Resource ids (Product or ProductVariant gids, `gid://archway/...` too) as uuids. Unknown ids are refused at their index. */
async function resolveIds(ctx: AdminGraphqlCtx, raw: readonly string[] | null | undefined, kind: "product" | "variant", field: string[], errors: GenericUserError[]): Promise<string[] | undefined> {
  if (raw == null) return undefined;
  checkInputSize(field.at(-1)!, raw.length);
  if (raw.length > MAX_IDS) {
    errors.push(error(field, `At most ${MAX_IDS} ids`, "INVALID_INPUT"));
    return undefined;
  }
  const out: string[] = [];
  for (const [i, id] of raw.entries()) {
    const row = kind === "product" ? await findProductByGid(ctx, id) : await findVariantByGid(ctx, id);
    if (row) out.push(row.id);
    else errors.push(kind === "product"
      ? error([...field, String(i)], `Product ${id} does not exist`, "PRODUCT_DOES_NOT_EXIST")
      : error([...field, String(i)], `Product variant ${id} does not exist`, "PRODUCT_VARIANT_DOES_NOT_EXIST"));
  }
  return [...new Set(out)];
}

/** The group fields of Shopify's SellingPlanGroupInput that Archway stores. `appId` is the app's own label for the group (app_name). */
function groupFieldsOf(input: Raw, errors: GenericUserError[]): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const key of ["description", "position", "merchantCode"] as const) if (input[key] != null) errors.push(error(["input", key], `Archway selling plan groups have no ${key}`));
  if (input.name !== undefined) {
    if (typeof input.name !== "string" || !input.name.trim()) errors.push(error(["input", "name"], "Name can't be blank", "BLANK"));
    else body.name = input.name;
  }
  if (input.appId !== undefined) body.appName = input.appId;
  if (input.options !== undefined) body.options = input.options ?? [];
  return body;
}

/** Where a path into the action's body (plans.ts groupInput) was written in SellingPlanGroupInput. `planAt[i]`: the input path of body plan i. */
function inputField(field: readonly string[] | null, planAt: readonly (string[] | null)[]): string[] {
  if (!field?.length) return ["input"];
  const [head, index, ...rest] = field;
  if (head === "appName") return ["input", "appId"];
  if (head !== "plans") return ["input", ...field];
  const at = index === undefined ? null : planAt[Number(index)];
  if (!at) return index === undefined ? ["input", "sellingPlansToCreate"] : ["input"];
  if (rest[0] === "billing") return [...at, "billingPolicy", "recurring", ...rest.slice(1)];
  if (rest[0] === "adjustment") return [...at, "pricingPolicies", "0", "fixed", "adjustmentValue"];
  return [...at, ...rest];
}

/**
 * Checks the body as the action will (plans.ts groupInput) before governance stores a request, so a write the action would refuse never waits for a
 * person. `optionNames`: the group's option names when the input leaves them as they are. Plans the input does not name have `planAt` null.
 */
function precheck(body: Record<string, unknown>, create: boolean, planAt: readonly (string[] | null)[], optionNames?: readonly string[]): GenericUserError[] {
  const plans = (body.plans ?? []) as PlanBody[];
  const errors: GenericUserError[] = [];
  const where = (i: number, key: string) => (planAt[i] ? [...planAt[i]!, key] : ["input"]);
  if (plans.length > MAX_PLANS) errors.push(error(["input", "sellingPlansToCreate"], `A selling plan group has at most ${MAX_PLANS} plans`, "SELLING_PLAN_COUNT_UPPER_BOUND"));
  const names = new Set<unknown>();
  const options = new Set<string>();
  const optionCount = ((body.options as unknown[] | undefined) ?? optionNames)?.length;
  if (create && body.options === undefined && plans.some((p) => Array.isArray(p.options) && p.options.length)) {
    errors.push(error(["input", "options"], "Give the group's option names when its plans have option values"));
  }
  for (const [i, p] of plans.entries()) {
    if (names.has(p.name)) errors.push(error(where(i, "name"), `Another plan in this group is named ${String(p.name)}`, "SELLING_PLAN_DUPLICATE_NAME"));
    names.add(p.name);
    const values = Array.isArray(p.options) ? p.options : [];
    if (optionCount !== undefined && values.length !== optionCount) errors.push(error(where(i, "options"), `Give a value for each of the group's ${optionCount} option(s)`));
    else if (values.length && options.has(JSON.stringify(values))) errors.push(error(where(i, "options"), "Another plan in this group has the same option values", "SELLING_PLAN_DUPLICATE_OPTIONS"));
    options.add(JSON.stringify(values));
  }
  if (errors.length) return errors;
  try {
    groupInput(optionNames && body.plans && body.options === undefined ? { ...body, options: [...optionNames] } : body, create);
    return [];
  } catch (e) {
    if (!(e instanceof WriteError) || e.status !== 400) throw e;
    return (e.userErrors ?? [{ field: null, message: e.message, code: "INVALID" }]).map((u) => error(inputField(u.field, planAt), u.message,
      /is too long$/.test(u.message) ? "TOO_LONG" : /must not be empty$/.test(u.message) ? "BLANK" : "INVALID"));
  }
}

// ---- mutations ----------------------------------------------------------------------------------

const refused = (key: "sellingPlanGroup" | "deletedSellingPlanGroupId" | "removedProductIds" | "removedProductVariantIds", errors: GenericUserError[], extra: Record<string, unknown> = {}) =>
  ({ [key]: null, ...extra, userErrors: clamp(errors) });
const noGroup = (field = ["id"]) => [error(field, "Selling plan group does not exist", "GROUP_DOES_NOT_EXIST")];

/** Reads the group a write left, now (the memo of what was read before the write is dropped). */
async function fresh(ctx: AdminGraphqlCtx, id: string) {
  ctx.memo.clear();
  const [g] = await readGroups(ctx.db, ctx.orgId, { groupId: id });
  return g ? groupNode(ctx, g) : null;
}

/**
 * Runs cm.selling_plan_group.update with `body` on `g`. A retry under the same Idempotency-Key reuses the stored request (whose expectedVersion is the
 * one it read) when it names the same group and body, as productUpdate does.
 */
async function updateRun(ctx: AdminGraphqlCtx, g: Group, body: Record<string, unknown>) {
  const prior = await findPriorGovRequest(ctx, "cm.selling_plan_group.update");
  const replay = prior && prior.id === g.group.id && canonicalJson((prior.body ?? {}) as Params) === canonicalJson(body as Params);
  const params: Params = replay ? prior : { id: g.group.id, expectedVersion: g.group.version, body: body as Params };
  return runGoverned(ctx, "cm.selling_plan_group.update", params, { field: ["id"], allowedCodes: GROUP_CODES, fallbackCode: "INVALID" });
}

/** Add or remove products or variants of a group: the whole list after the change, through cm.selling_plan_group.update. */
async function changeResources(ctx: AdminGraphqlCtx, args: { id: string; ids: string[] }, kind: "product" | "variant", add: boolean) {
  const field = [kind === "product" ? "productIds" : "productVariantIds"];
  const removedKey = kind === "product" ? "removedProductIds" : "removedProductVariantIds";
  const g = await findGroup(ctx, args.id);
  if (!g) return add ? refused("sellingPlanGroup", noGroup()) : refused(removedKey, noGroup());
  const errors: GenericUserError[] = [];
  if (!args.ids.length) errors.push(error(field, "Give at least one id", "RESOURCE_LIST_IS_EMPTY"));
  const ids = (await resolveIds(ctx, args.ids, kind, field, errors)) ?? [];
  if (errors.length) return add ? refused("sellingPlanGroup", errors) : refused(removedKey, errors);
  const current = kind === "product" ? g.productIds : g.variantIds;
  const next = add ? [...new Set([...current, ...ids])] : current.filter((x) => !ids.includes(x));
  const ran = await updateRun(ctx, g, { [kind === "product" ? "productIds" : "variantIds"]: next });
  if (!ran.ok) return add ? refused("sellingPlanGroup", ran.userErrors) : refused(removedKey, ran.userErrors);
  if (add) return { sellingPlanGroup: await fresh(ctx, g.group.id), userErrors: [] };
  const gone = current.filter((x) => ids.includes(x));
  const rows = kind === "product" ? await loadProducts(ctx, gone) : await loadVariants(ctx, gone);
  return { [removedKey]: rows.map((r) => adminGid(kind === "product" ? "Product" : "ProductVariant", r.legacyId)), userErrors: [] };
}

type ResourceMembership = { id: string; sellingPlanGroupIds: string[] };

function membership(kind: "product" | "variant", operation: "join" | "leave") {
  return async (_parent: unknown, args: ResourceMembership, ctx: AdminGraphqlCtx) => {
    const action = "cm.selling_plan_group.set_membership";
    const field = ["sellingPlanGroupIds"];
    const resultKey = kind === "product" ? "product" : "productVariant";
    const fail = (errors: GenericUserError[]) => ({ [resultKey]: null, userErrors: clamp(errors) });
    checkInputSize(field[0], args.sellingPlanGroupIds.length);
    if (!args.sellingPlanGroupIds.length) return fail([error(field, "Give at least one group", "RESOURCE_LIST_IS_EMPTY")]);
    const variant = kind === "variant" ? await findVariantByGid(ctx, args.id) : null;
    if (kind === "variant" && !variant) return fail([error(["id"], "Variant not found", "PRODUCT_VARIANT_DOES_NOT_EXIST")]);
    const product = variant ? (await loadProducts(ctx, [variant.productId]))[0] : await findProductByGid(ctx, args.id);
    if (!product) return fail([error(["id"], "Product not found", "PRODUCT_DOES_NOT_EXIST")]);
    try {
      const params = await catalogSnapshot(ctx, action, { kind, operation, ...args }, async () => {
        const keys = args.sellingPlanGroupIds.map(id => parseTypedGid(id, "SellingPlanGroup"));
        const g = sellingPlanGroups;
        const rows = await ctx.db.select({ id: g.id, legacyId: g.legacyId, expectedVersion: g.version }).from(g).where(and(
          eq(g.orgId, ctx.orgId), or(inArray(g.id, keys.flatMap(k => k?.kind === "uuid" ? [k.id] : [])),
            inArray(g.legacyId, keys.flatMap(k => k?.kind === "legacy" ? [k.legacyId] : []))),
        )).orderBy(g.id);
        const found = new Set(rows.flatMap(r => [r.id, String(r.legacyId)]));
        keys.forEach((key, index) => {
          if (!key || !found.has(key.kind === "uuid" ? key.id : String(key.legacyId))) {
            throw userError(404, [...field, index], "Selling plan group not found", "GROUP_DOES_NOT_EXIST");
          }
        });
        const targets = rows.map(({ id, expectedVersion }) => ({ id, expectedVersion }));
        return { body: { kind, operation, resourceId: variant?.id ?? product.id, targets } };
      });
      const ran = await runGoverned(ctx, action, params, { field, allowedCodes: GROUP_CODES, fallbackCode: "INVALID" });
      if (!ran.ok) return fail(ran.userErrors);
      ctx.memo.clear();
      return { [resultKey]: variant ? variantNode(ctx, variant, product) : productNode(ctx, product), userErrors: [] };
    } catch (e) {
      const errors = mapWriteError(e, field);
      if (!errors) throw e;
      return fail(errors);
    }
  };
}

export const sellingPlanGroupMutationResolvers: Record<string, (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown> = {
  sellingPlanGroupCreate: async (_p, { input, resources }: { input: Raw; resources?: Raw | null }, ctx) => {
    const errors: GenericUserError[] = [];
    const body = groupFieldsOf(input, errors);
    if (input.name === undefined) errors.push(error(["input", "name"], "Name can't be blank", "BLANK"));
    if (input.sellingPlansToUpdate?.length || input.sellingPlansToDelete?.length) errors.push(error(["input"], "A new group has no plans to update or delete", "INVALID_INPUT"));
    const currency = await shopCurrency(ctx);
    const toCreate: Raw[] = input.sellingPlansToCreate ?? [];
    if (!toCreate.length) errors.push(error(["input", "sellingPlansToCreate"], "A selling plan group needs at least one plan", "SELLING_PLAN_COUNT_LOWER_BOUND"));
    const plans = toCreate.map((p, i) => planInputOf(p, ["input", "sellingPlansToCreate", String(i)], undefined, currency, errors));
    const productIds = await resolveIds(ctx, resources?.productIds, "product", ["resources", "productIds"], errors);
    const variantIds = await resolveIds(ctx, resources?.productVariantIds, "variant", ["resources", "productVariantIds"], errors);
    if (errors.length) return refused("sellingPlanGroup", errors);
    body.plans = plans;
    if (productIds) body.productIds = productIds;
    if (variantIds) body.variantIds = variantIds;
    const invalid = precheck(body, true, toCreate.map((_p, i) => ["input", "sellingPlansToCreate", String(i)]));
    if (invalid.length) return refused("sellingPlanGroup", invalid);
    const ran = await runGoverned(ctx, "cm.selling_plan_group.create", { body: body as Params }, { field: ["input"], allowedCodes: GROUP_CODES, fallbackCode: "INVALID" });
    if (!ran.ok) return refused("sellingPlanGroup", ran.userErrors);
    const made = (ran.result.body as { id: string }).id;
    return { sellingPlanGroup: await fresh(ctx, made), userErrors: [] };
  },

  sellingPlanGroupUpdate: async (_p, { id, input }: { id: string; input: Raw }, ctx) => {
    const g = await findGroup(ctx, id);
    if (!g) return refused("sellingPlanGroup", noGroup(), { deletedSellingPlanIds: null });
    const errors: GenericUserError[] = [];
    const body = groupFieldsOf(input, errors);
    const currency = await shopCurrency(ctx);
    const touched = input.sellingPlansToCreate?.length || input.sellingPlansToUpdate?.length || input.sellingPlansToDelete?.length || input.options !== undefined;
    const deleted: PlanRow[] = [];
    const planAt: (string[] | null)[] = [];
    if (touched) {
      const byGid = new Map(g.plans.map((p) => [adminGid("SellingPlan", p.legacyId), p]));
      const planOf = (raw: unknown) => {
        const parsed = typeof raw === "string" ? parseTypedGid(raw, "SellingPlan") : null;
        return parsed?.kind === "legacy" ? byGid.get(adminGid("SellingPlan", parsed.legacyId)) : parsed ? g.plans.find((p) => p.id === parsed.id) : undefined;
      };
      for (const [i, raw] of (input.sellingPlansToDelete ?? []).entries()) {
        const p = planOf(raw);
        if (p) deleted.push(p);
        else errors.push(error(["input", "sellingPlansToDelete", String(i)], `Selling plan ${raw} is not in this group`, "PLAN_DOES_NOT_EXIST"));
      }
      const updates = new Map<string, Raw>();
      for (const [i, raw] of (input.sellingPlansToUpdate ?? [] as Raw[]).entries()) {
        const p = raw.id == null ? undefined : planOf(raw.id);
        if (raw.id == null) errors.push(error(["input", "sellingPlansToUpdate", String(i), "id"], "Give the id of the plan to update", "PLAN_ID_MUST_BE_SPECIFIED_TO_UPDATE"));
        else if (!p || deleted.includes(p)) errors.push(error(["input", "sellingPlansToUpdate", String(i), "id"], `Selling plan ${raw.id} is not in this group`, "PLAN_DOES_NOT_EXIST"));
        else updates.set(p.id, { raw, i });
      }
      const keptPlans = g.plans.filter((p) => !deleted.includes(p));
      const kept = keptPlans.map((p) => {
        const change = updates.get(p.id);
        return change ? planInputOf(change.raw, ["input", "sellingPlansToUpdate", String(change.i)], planBodyOf(p), currency, errors) : planBodyOf(p);
      });
      const toCreate: Raw[] = input.sellingPlansToCreate ?? [];
      const added = toCreate.map((raw: Raw, i: number) => planInputOf(raw, ["input", "sellingPlansToCreate", String(i)], undefined, currency, errors));
      body.plans = [...kept, ...added];
      planAt.push(...keptPlans.map((p) => (updates.has(p.id) ? ["input", "sellingPlansToUpdate", String(updates.get(p.id)!.i)] : null)),
        ...toCreate.map((_p, i) => ["input", "sellingPlansToCreate", String(i)]));
      if (!(body.plans as unknown[]).length) errors.push(error(["input", "sellingPlansToDelete"], "A selling plan group needs at least one plan", "SELLING_PLAN_COUNT_LOWER_BOUND"));
    }
    if (errors.length) return refused("sellingPlanGroup", errors, { deletedSellingPlanIds: null });
    if (!Object.keys(body).length) return { sellingPlanGroup: groupNode(ctx, g), deletedSellingPlanIds: [], userErrors: [] };
    const invalid = precheck(body, false, planAt, g.group.optionNames);
    if (invalid.length) return refused("sellingPlanGroup", invalid, { deletedSellingPlanIds: null });
    const ran = await updateRun(ctx, g, body);
    if (!ran.ok) return refused("sellingPlanGroup", ran.userErrors, { deletedSellingPlanIds: null });
    return { sellingPlanGroup: await fresh(ctx, g.group.id), deletedSellingPlanIds: deleted.map((p) => adminGid("SellingPlan", p.legacyId)), userErrors: [] };
  },

  sellingPlanGroupDelete: async (_p, { id }: { id: string }, ctx) => {
    const g = await findGroup(ctx, id);
    if (!g) return refused("deletedSellingPlanGroupId", noGroup());
    const prior = await findPriorGovRequest(ctx, "cm.selling_plan_group.delete");
    const params: Params = prior && prior.id === g.group.id ? prior : { id: g.group.id, expectedVersion: g.group.version };
    const ran = await runGoverned(ctx, "cm.selling_plan_group.delete", params, { field: ["id"], allowedCodes: GROUP_CODES, fallbackCode: "INVALID" });
    if (!ran.ok) return refused("deletedSellingPlanGroupId", ran.userErrors);
    return { deletedSellingPlanGroupId: adminGid("SellingPlanGroup", g.group.legacyId), userErrors: [] };
  },

  productJoinSellingPlanGroups: membership("product", "join"),
  productLeaveSellingPlanGroups: membership("product", "leave"),
  productVariantJoinSellingPlanGroups: membership("variant", "join"),
  productVariantLeaveSellingPlanGroups: membership("variant", "leave"),
  sellingPlanGroupAddProducts: (_p, { id, productIds }: { id: string; productIds: string[] }, ctx) => changeResources(ctx, { id, ids: productIds }, "product", true),
  sellingPlanGroupRemoveProducts: (_p, { id, productIds }: { id: string; productIds: string[] }, ctx) => changeResources(ctx, { id, ids: productIds }, "product", false),
  sellingPlanGroupAddProductVariants: (_p, { id, productVariantIds }: { id: string; productVariantIds: string[] }, ctx) =>
    changeResources(ctx, { id, ids: productVariantIds }, "variant", true),
  sellingPlanGroupRemoveProductVariants: (_p, { id, productVariantIds }: { id: string; productVariantIds: string[] }, ctx) =>
    changeResources(ctx, { id, ids: productVariantIds }, "variant", false),
};
