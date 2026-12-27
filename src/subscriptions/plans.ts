// Selling plan groups and their plans: what the admin writes (create, update, delete), what a plan does to a price, and the reads the Storefront API,
// the cart and checkout share. Every write queues its outbox event in the caller's transaction (selling_plan_groups/create|update|delete).
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { versionedTargets } from "../admin/versioned-targets.ts";
import { allocateLegacyIds, requireVersion, summary } from "../admin/catalog.ts";
import { assertKnownKeys, object, uuid, WriteError } from "../admin/input.ts";
import { array, int, nullableStr, oneOf, str } from "../content/input.ts";
import { queueContentEvent } from "../content/common.ts";
import { allColumns, packRow, unpackRow } from "../db/packed-rows.ts";
import { prepared } from "../db/prepared.ts";
import type { Queryable, Tx } from "../db/client.ts";
import * as cm from "../db/schema.ts";
import type { AdjustmentType, IntervalUnit } from "../db/schema.ts";
import { gid } from "../format.ts";
import { categoryInput, termColumns, termsInput, termsOf, termsView } from "./deferred.ts";
import type { DeferredTerms } from "./deferred.ts";
import { NOT_GROUP_OWNER, requireOwner, requireShopApp } from "./ownership.ts";

export type GroupRow = typeof cm.sellingPlanGroups.$inferSelect;
export type PlanRow = typeof cm.sellingPlans.$inferSelect;
export type Group = { group: GroupRow; plans: PlanRow[]; productIds: string[]; variantIds: string[] };

export const INTERVALS = ["DAY", "WEEK", "MONTH", "YEAR"] as const satisfies readonly IntervalUnit[];
const ADJUSTMENTS = ["none", "percentage", "fixed_amount", "price"] as const satisfies readonly AdjustmentType[];
/** Shopify's limits: three options on a group, 31 plans in one. */
const MAX_OPTIONS = 3;
const MAX_PLANS = 31;
const MAX_TRIAL_DAYS = 730;

/** What one unit costs on a plan. A percentage rounds the amount taken off half up; a fixed amount cannot take a unit below zero. */
export function adjustedUnit(plan: Pick<PlanRow, "adjustmentType" | "adjustmentValue">, unitMinor: bigint): bigint {
  switch (plan.adjustmentType) {
    case "percentage": return unitMinor - (unitMinor * plan.adjustmentValue + 50n) / 100n;
    case "fixed_amount": return plan.adjustmentValue >= unitMinor ? 0n : unitMinor - plan.adjustmentValue;
    case "price": return plan.adjustmentValue;
    default: return unitMinor;
  }
}

// ---- input --------------------------------------------------------------------------------------

export type PlanInput = {
  id?: string; name: string; description: string | null | undefined; options: string[]; position: number;
  trialDays: number;
  /** A subscription's interval; null on a pre-order or try-before-you-buy plan, which has `terms` instead (src/subscriptions/deferred.ts). */
  billing: { interval: IntervalUnit; intervalCount: number } | null; terms: DeferredTerms | null; adjustment: { type: AdjustmentType; value: number };
};
/** `appId`: the app that owns the group (db/0807), null for the shop's; undefined leaves it as it is (on a create: the requesting app's, else the shop's). */
export type GroupInput = {
  name?: string; appName?: string | null; appId?: string | null; options?: string[]; plans?: PlanInput[]; productIds?: string[]; variantIds?: string[];
};

const MAX_GROUP_RESOURCES = 250;
const uuidList = (value: unknown, field: string) => array(value, field, MAX_GROUP_RESOURCES)?.map((v, i) => uuid(v, `${field}[${i}]`));

const PLAN_KEYS = ["id", "name", "category", "description", "options", "billing", "delivery", "adjustment", "trialDays"] as const;
const GROUP_KEYS = ["name", "appName", "appId", "options", "plans", "productIds", "variantIds"] as const;

function planInput(raw: unknown, at: string, position: number): PlanInput {
  const p = object(raw, at);
  assertKnownKeys(p, PLAN_KEYS, at);
  const category = categoryInput(p.category, `${at}.category`);
  const terms = category === "SUBSCRIPTION" ? null : termsInput(category, p.billing, p.delivery, at);
  if (terms && p.trialDays !== undefined && p.trialDays !== 0) throw new WriteError(400, `${at}.trialDays is only for a SUBSCRIPTION plan`);
  return { ...common(p, at, position), billing: terms ? null : subscriptionBilling(p, at), terms };
}

function subscriptionBilling(p: Record<string, unknown>, at: string): { interval: IntervalUnit; intervalCount: number } {
  const billing = object(p.billing, `${at}.billing`);
  assertKnownKeys(billing, ["interval", "intervalCount"], `${at}.billing`);
  const interval = oneOf(billing.interval, `${at}.billing.interval`, INTERVALS);
  const intervalCount = int(billing.intervalCount ?? 1, `${at}.billing.intervalCount`, 365);
  if (!intervalCount || intervalCount < 1) throw new WriteError(400, `${at}.billing.intervalCount must be at least 1`);
  if (p.delivery !== undefined) {
    const delivery = object(p.delivery, `${at}.delivery`);
    assertKnownKeys(delivery, ["interval", "intervalCount"], `${at}.delivery`);
    if (delivery.interval !== interval || (delivery.intervalCount ?? 1) !== intervalCount) throw new WriteError(400, `${at}.delivery must match billing: an order is made for each invoice`);
  }
  return { interval, intervalCount };
}

function common(p: Record<string, unknown>, at: string, position: number) {
  const adjustment = p.adjustment === undefined || p.adjustment === null ? { type: "none" as const, value: 0 } : (() => {
    const a = object(p.adjustment, `${at}.adjustment`);
    assertKnownKeys(a, ["type", "value"], `${at}.adjustment`);
    const type = oneOf(a.type, `${at}.adjustment.type`, ADJUSTMENTS);
    const value = type === "none" ? 0 : int(a.value, `${at}.adjustment.value`, type === "percentage" ? 100 : 2_000_000_000);
    if (value === undefined) throw new WriteError(400, `${at}.adjustment.value is required`);
    return { type, value };
  })();
  return {
    id: p.id === undefined ? undefined : uuid(p.id, `${at}.id`),
    name: str(p.name, `${at}.name`, { max: 255 }),
    description: nullableStr(p.description, `${at}.description`, { max: 2000, empty: true }),
    options: (array(p.options, `${at}.options`, MAX_OPTIONS) ?? []).map((o, i) => str(o, `${at}.options[${i}]`, { max: 255 })),
    position,
    trialDays: int(p.trialDays, `${at}.trialDays`, MAX_TRIAL_DAYS) ?? 0,
    adjustment,
  };
}

/** A group's input. `create`: a name is required. Every plan's option values line up with the group's option names. */
export function groupInput(body: Record<string, unknown>, create = false): GroupInput {
  assertKnownKeys(body, create ? GROUP_KEYS : [...GROUP_KEYS, "expectedVersion"]);
  const name = body.name === undefined ? undefined : str(body.name, "name", { max: 255 });
  if (create && name === undefined) throw new WriteError(400, "name is required");
  const options = array(body.options, "options", MAX_OPTIONS)?.map((o, i) => str(o, `options[${i}]`, { max: 255 }));
  const plans = array(body.plans, "plans", MAX_PLANS)?.map((p, i) => planInput(p, `plans[${i}]`, i));
  if (create && !plans?.length) throw new WriteError(400, "a group needs at least one plan");
  if (plans) {
    const optionCount = options?.length;
    for (const [i, p] of plans.entries()) {
      if (optionCount !== undefined && p.options.length !== optionCount) throw new WriteError(400, `plans[${i}].options must give a value for each of the group's ${optionCount} option(s)`);
    }
    if (new Set(plans.map((p) => p.name)).size !== plans.length) throw new WriteError(400, "plan names must be different within a group");
    if (new Set(plans.map((p) => p.options.join("\u0000"))).size !== plans.length && plans.some((p) => p.options.length)) throw new WriteError(400, "two plans have the same option values");
    if (create && options === undefined && plans.some((p) => p.options.length)) throw new WriteError(400, "give the group's option names with `options` when plans have option values");
  }
  const appName = body.appName === undefined ? undefined : nullableStr(body.appName, "appName", { max: 255 });
  const appId = body.appId === undefined ? undefined : body.appId === null ? null : uuid(body.appId, "appId");
  return { name, appName, appId, options, plans, productIds: uuidList(body.productIds, "productIds"), variantIds: uuidList(body.variantIds, "variantIds") };
}

// ---- reads --------------------------------------------------------------------------------------

export async function readGroups(db: Queryable, orgId: string, only?: { groupId?: string; groupIds?: string[]; productIds?: string[]; variantIds?: string[] }): Promise<Group[]> {
  const g = cm.sellingPlanGroups;
  let ids: string[] | undefined;
  if (only?.groupId) ids = [only.groupId];
  else if (only?.groupIds) ids = only.groupIds;
  else if (only?.productIds || only?.variantIds) {
    const byProduct = only.productIds?.length ? await db.select({ id: cm.sellingPlanGroupProducts.groupId }).from(cm.sellingPlanGroupProducts)
      .where(and(eq(cm.sellingPlanGroupProducts.orgId, orgId), inArray(cm.sellingPlanGroupProducts.productId, only.productIds))) : [];
    const byVariant = only.variantIds?.length ? await db.select({ id: cm.sellingPlanGroupVariants.groupId }).from(cm.sellingPlanGroupVariants)
      .where(and(eq(cm.sellingPlanGroupVariants.orgId, orgId), inArray(cm.sellingPlanGroupVariants.variantId, only.variantIds))) : [];
    ids = [...new Set([...byProduct, ...byVariant].map((r) => r.id))];
    if (!ids.length) return [];
  }
  const groups = await db.select().from(g).where(and(eq(g.orgId, orgId), ids ? inArray(g.id, ids) : undefined)).orderBy(asc(g.legacyId));
  if (!groups.length) return [];
  const groupIds = groups.map((x) => x.id);
  const plans = await db.select().from(cm.sellingPlans).where(and(eq(cm.sellingPlans.orgId, orgId), inArray(cm.sellingPlans.groupId, groupIds))).orderBy(asc(cm.sellingPlans.position), asc(cm.sellingPlans.legacyId));
  const products = await db.select().from(cm.sellingPlanGroupProducts).where(and(eq(cm.sellingPlanGroupProducts.orgId, orgId), inArray(cm.sellingPlanGroupProducts.groupId, groupIds)));
  const variants = await db.select().from(cm.sellingPlanGroupVariants).where(and(eq(cm.sellingPlanGroupVariants.orgId, orgId), inArray(cm.sellingPlanGroupVariants.groupId, groupIds)));
  return groups.map((group) => ({
    group,
    plans: plans.filter((p) => p.groupId === group.id),
    productIds: products.filter((p) => p.groupId === group.id).map((p) => p.productId),
    variantIds: variants.filter((v) => v.groupId === group.id).map((v) => v.variantId),
  }));
}

// ---- admin writes -------------------------------------------------------------------------------

const groupPayload = (g: Group) => ({
  id: Number(g.group.legacyId), admin_graphql_api_id: gid("SellingPlanGroup", g.group.legacyId), name: g.group.name, app_id: g.group.appName,
  options: g.group.optionNames, product_ids: g.productIds, variant_ids: g.variantIds,
  selling_plans: g.plans.map((p) => ({
    id: Number(p.legacyId), admin_graphql_api_id: gid("SellingPlan", p.legacyId), name: p.name, description: p.description, options: p.optionValues,
    trial_days: p.trialDays,
    billing_policy: { interval: p.billingInterval, interval_count: p.billingIntervalCount },
    delivery_policy: { interval: p.deliveryInterval, interval_count: p.deliveryIntervalCount },
    pricing_policies: [{ adjustment_type: p.adjustmentType, adjustment_value: p.adjustmentValue.toString() }],
  })),
});

/** A plan's `billing` and `delivery`: a subscription's interval, or a deferred plan's terms. */
function planPolicies(p: PlanRow) {
  const terms = termsOf(p);
  return terms ? termsView(terms) : {
    billing: { interval: p.billingInterval, intervalCount: p.billingIntervalCount }, delivery: { interval: p.deliveryInterval, intervalCount: p.deliveryIntervalCount },
  };
}

export const present = (g: Group) => ({
  ...summary(g.group), gid: gid("SellingPlanGroup", g.group.legacyId), name: g.group.name, appName: g.group.appName, appId: g.group.appId, options: g.group.optionNames,
  productIds: g.productIds, variantIds: g.variantIds,
  plans: g.plans.map((p) => ({
    id: p.id, legacyId: Number(p.legacyId), gid: gid("SellingPlan", p.legacyId), name: p.name, description: p.description, options: p.optionValues, position: p.position,
    category: p.category, ...planPolicies(p),
    adjustment: { type: p.adjustmentType, value: Number(p.adjustmentValue) }, trialDays: p.trialDays, version: p.version,
  })),
});

async function checkOffered(tx: Tx, orgId: string, productIds: string[] | undefined, variantIds: string[] | undefined) {
  if (productIds?.length) {
    const found = await tx.select({ id: cm.products.id }).from(cm.products).where(and(eq(cm.products.orgId, orgId), inArray(cm.products.id, productIds)));
    if (found.length !== new Set(productIds).size) throw new WriteError(400, "productIds names a product that does not exist");
  }
  if (variantIds?.length) {
    const found = await tx.select({ id: cm.variants.id }).from(cm.variants).where(and(eq(cm.variants.orgId, orgId), inArray(cm.variants.id, variantIds)));
    if (found.length !== new Set(variantIds).size) throw new WriteError(400, "variantIds names a variant that does not exist");
  }
}

const planValues = (orgId: string, groupId: string, p: PlanInput) => ({
  orgId, groupId, name: p.name, description: p.description ?? null, optionValues: p.options, position: p.position,
  billingInterval: p.billing?.interval ?? null, billingIntervalCount: p.billing?.intervalCount ?? null,
  deliveryInterval: p.billing?.interval ?? null, deliveryIntervalCount: p.billing?.intervalCount ?? null, ...termColumns(p.terms),
  adjustmentType: p.adjustment.type, adjustmentValue: BigInt(p.adjustment.value), trialDays: p.trialDays,
});

const one = async (tx: Tx, orgId: string, groupId: string) => (await readGroups(tx, orgId, { groupId }))[0];

/** Who is writing a group: the requesting app's id (undefined for a person or an agent key), and whether it is the shop's owner. */
export type GroupWriter = { app?: string; owner: boolean };

/**
 * Who owns a group a write leaves: an app owns what it makes and cannot give a group away or take one. Only an owner names another owner (any app of the
 * shop, or none): a group's app owns every contract a checkout of its plans makes, which is the owner's choice (cm.subscription.assign_app).
 */
async function groupOwner(tx: Tx, orgId: string, by: GroupWriter, asked: string | null | undefined, current: string | null | undefined): Promise<string | null | undefined> {
  if (by.app !== undefined) {
    if (asked !== undefined && asked !== (current === undefined ? by.app : current)) throw new WriteError(403, "An app can only assign a selling plan group to itself");
    return current === undefined ? by.app : undefined;
  }
  if (asked !== undefined && asked !== (current ?? null) && !by.owner) throw new WriteError(403, "Only an owner can choose which app owns a selling plan group");
  if (asked !== undefined) await requireShopApp(tx, orgId, asked);
  return current === undefined ? asked ?? null : asked;
}

export async function createGroup(tx: Tx, orgId: string, input: GroupInput, by: GroupWriter) {
  const appId = await groupOwner(tx, orgId, by, input.appId, undefined);
  await checkOffered(tx, orgId, input.productIds, input.variantIds);
  const plans = input.plans ?? [];
  const [groupLegacy, ...planLegacy] = await allocateLegacyIds(tx, orgId, 1 + plans.length);
  const groupId = randomUUIDv7();
  await tx.insert(cm.sellingPlanGroups).values({ orgId, id: groupId, legacyId: groupLegacy, name: input.name!, appName: input.appName ?? null, appId, optionNames: input.options ?? [] });
  if (plans.length) await tx.insert(cm.sellingPlans).values(plans.map((p, i) => ({ ...planValues(orgId, groupId, p), id: randomUUIDv7(), legacyId: planLegacy[i] })));
  if (input.productIds?.length) await tx.insert(cm.sellingPlanGroupProducts).values([...new Set(input.productIds)].map((productId) => ({ orgId, groupId, productId })));
  if (input.variantIds?.length) await tx.insert(cm.sellingPlanGroupVariants).values([...new Set(input.variantIds)].map((variantId) => ({ orgId, groupId, variantId })));
  const made = await one(tx, orgId, groupId);
  await queueContentEvent(tx, orgId, "selling_plan_groups/create", groupPayload(made));
  return present(made);
}

/** An app changes only its own groups: never the shop's (app_id null, a person's) or another app's. */
const requireGroupWriter = (app: string | undefined, group: GroupRow) => requireOwner(app, group, NOT_GROUP_OWNER);

// A product-side edit is one approval, including all the groups that will be changed.
export async function changeMembership(tx: Tx, orgId: string, body: Record<string, unknown>, app: string | undefined) {
  assertKnownKeys(body, ["targets", "kind", "operation", "resourceId"]);
  const kind = oneOf(body.kind, "kind", ["product", "variant"]);
  const join = oneOf(body.operation, "operation", ["join", "leave"]) === "join";
  const resourceId = uuid(body.resourceId, "resourceId");
  const versions = versionedTargets(body.targets);
  const ids = [...versions.keys()];
  const g = cm.sellingPlanGroups;
  const groups = await tx.select().from(g).where(and(eq(g.orgId, orgId), inArray(g.id, ids))).orderBy(g.id).for("no key update");
  if (groups.length !== ids.length) throw new WriteError(404, "Selling plan group not found");
  for (const group of groups) {
    requireGroupWriter(app, group);
    requireVersion(versions.get(group.id)!, group.version);
  }
  await checkOffered(tx, orgId, kind === "product" ? [resourceId] : undefined, kind === "variant" ? [resourceId] : undefined);
  let changed: { groupId: string }[];
  if (kind === "product") {
    const p = cm.sellingPlanGroupProducts;
    changed = join
      ? await tx.insert(p).values(ids.map(groupId => ({ orgId, groupId, productId: resourceId }))).onConflictDoNothing().returning({ groupId: p.groupId })
      : await tx.delete(p).where(and(eq(p.orgId, orgId), inArray(p.groupId, ids), eq(p.productId, resourceId))).returning({ groupId: p.groupId });
  } else {
    const v = cm.sellingPlanGroupVariants;
    changed = join
      ? await tx.insert(v).values(ids.map(groupId => ({ orgId, groupId, variantId: resourceId }))).onConflictDoNothing().returning({ groupId: v.groupId })
      : await tx.delete(v).where(and(eq(v.orgId, orgId), inArray(v.groupId, ids), eq(v.variantId, resourceId))).returning({ groupId: v.groupId });
  }
  if (changed.length) {
    const groupIds = changed.map(row => row.groupId);
    if (join) {
      const links = kind === "product" ? cm.sellingPlanGroupProducts : cm.sellingPlanGroupVariants;
      const [over] = await tx.select({ id: links.groupId }).from(links)
        .where(and(eq(links.orgId, orgId), inArray(links.groupId, groupIds)))
        .groupBy(links.groupId).having(sql`count(*) > ${MAX_GROUP_RESOURCES}`).limit(1);
      if (over) throw new WriteError(400, `A group can include at most ${MAX_GROUP_RESOURCES} ${kind}s`);
    }
    await tx.update(g).set({ version: sql`${g.version} + 1`, updatedAt: new Date() }).where(and(eq(g.orgId, orgId), inArray(g.id, groupIds)));
    for (const group of await readGroups(tx, orgId, { groupIds })) {
      await queueContentEvent(tx, orgId, "selling_plan_groups/update", groupPayload(group));
    }
  }
  return { resourceId, changed: changed.length };
}

export async function updateGroup(tx: Tx, orgId: string, id: string, expected: number, input: GroupInput, by: GroupWriter) {
  const g = cm.sellingPlanGroups;
  const [current] = await tx.select().from(g).where(and(eq(g.orgId, orgId), eq(g.id, id))).for("no key update");
  if (!current) throw new WriteError(404, "Selling plan group not found");
  requireGroupWriter(by.app, current);
  requireVersion(expected, current.version);
  const appId = await groupOwner(tx, orgId, by, input.appId, current.appId);
  await checkOffered(tx, orgId, input.productIds, input.variantIds);
  const optionNames = input.options ?? current.optionNames;
  if (input.options && !input.plans) throw new WriteError(400, "changing options needs the plans' option values too: send `plans` as well");
  await tx.update(g).set({ name: input.name, appName: input.appName, appId, optionNames, updatedAt: new Date(), version: current.version + 1 })
    .where(and(eq(g.orgId, orgId), eq(g.id, id)));

  if (input.plans) {
    const existing = await tx.select().from(cm.sellingPlans).where(and(eq(cm.sellingPlans.orgId, orgId), eq(cm.sellingPlans.groupId, id)));
    const byId = new Map(existing.map((p) => [p.id, p]));
    for (const p of input.plans) if (p.id && !byId.has(p.id)) throw new WriteError(400, `plan ${p.id} is not in this group`);
    if (input.plans.some((p) => p.options.length !== optionNames.length)) throw new WriteError(400, `each plan needs a value for each of the group's ${optionNames.length} option(s)`);
    const kept = new Set(input.plans.flatMap((p) => (p.id ? [p.id] : [])));
    const dropped = existing.filter((p) => !kept.has(p.id)).map((p) => p.id);
    // Cart lines on a dropped plan fall back to one-time purchases (the foreign key's SET NULL); contracts keep their own snapshot.
    if (dropped.length) await tx.delete(cm.sellingPlans).where(and(eq(cm.sellingPlans.orgId, orgId), inArray(cm.sellingPlans.id, dropped)));
    const fresh = input.plans.filter((p) => !p.id);
    const legacy = fresh.length ? await allocateLegacyIds(tx, orgId, fresh.length) : [];
    for (const p of input.plans) {
      if (p.id) {
        const before = byId.get(p.id)!;
        await tx.update(cm.sellingPlans).set({ ...planValues(orgId, id, p), version: before.version + 1 }).where(and(eq(cm.sellingPlans.orgId, orgId), eq(cm.sellingPlans.id, p.id)));
      }
    }
    if (fresh.length) await tx.insert(cm.sellingPlans).values(fresh.map((p, i) => ({ ...planValues(orgId, id, p), id: randomUUIDv7(), legacyId: legacy[i] })));
  }
  if (input.productIds) {
    await tx.delete(cm.sellingPlanGroupProducts).where(and(eq(cm.sellingPlanGroupProducts.orgId, orgId), eq(cm.sellingPlanGroupProducts.groupId, id)));
    if (input.productIds.length) await tx.insert(cm.sellingPlanGroupProducts).values([...new Set(input.productIds)].map((productId) => ({ orgId, groupId: id, productId })));
  }
  if (input.variantIds) {
    await tx.delete(cm.sellingPlanGroupVariants).where(and(eq(cm.sellingPlanGroupVariants.orgId, orgId), eq(cm.sellingPlanGroupVariants.groupId, id)));
    if (input.variantIds.length) await tx.insert(cm.sellingPlanGroupVariants).values([...new Set(input.variantIds)].map((variantId) => ({ orgId, groupId: id, variantId })));
  }
  const made = await one(tx, orgId, id);
  await queueContentEvent(tx, orgId, "selling_plan_groups/update", groupPayload(made));
  return present(made);
}

export async function deleteGroup(tx: Tx, orgId: string, id: string, expected: number, app?: string) {
  const g = cm.sellingPlanGroups;
  const [current] = await tx.select().from(g).where(and(eq(g.orgId, orgId), eq(g.id, id))).for("no key update");
  if (!current) throw new WriteError(404, "Selling plan group not found");
  requireGroupWriter(app, current);
  requireVersion(expected, current.version);
  const gone = await one(tx, orgId, id);
  await tx.delete(g).where(and(eq(g.orgId, orgId), eq(g.id, id)));
  await queueContentEvent(tx, orgId, "selling_plan_groups/delete", { id: Number(current.legacyId), admin_graphql_api_id: gid("SellingPlanGroup", current.legacyId) });
  return present(gone);
}

// ---- reads for the cart and checkout ------------------------------------------------------------

export type PlanInfo = { plan: PlanRow; group: GroupRow };

const planFields = allColumns(cm.sellingPlans);
const groupFields = allColumns(cm.sellingPlanGroups);
const readPlans = prepared<[orgId: string, ids: string[], legacy: string[]], { plan: (string | null)[]; group: (string | null)[] }>(
  "selling_plans", sql`
    select ${packRow(planFields)} as plan, ${packRow(groupFields)} as "group"
    from base.cm__selling_plans
    join base.cm__selling_plan_groups on cm__selling_plan_groups.org_id = cm__selling_plans.org_id and cm__selling_plan_groups.id = cm__selling_plans.group_id
    where cm__selling_plans.org_id = $1 and (cm__selling_plans.id = any($2::uuid[]) or cm__selling_plans.legacy_id = any($3::bigint[]))`);

async function plansByKey(db: Queryable, orgId: string, ids: string[], legacy: string[]): Promise<PlanInfo[]> {
  return (await readPlans(db, orgId, ids, legacy)).map((r) => ({
    plan: unpackRow(planFields, r.plan), group: unpackRow(groupFields, r.group),
  }));
}

/** The plans (with their groups) the given ids name, by id. Ids that name nothing are left out. */
export async function loadPlans(db: Queryable, orgId: string, planIds: readonly string[]): Promise<Map<string, PlanInfo>> {
  const ids = [...new Set(planIds)];
  if (!ids.length) return new Map();
  const rows = await plansByKey(db, orgId, ids, []);
  return new Map(rows.map((r) => [r.plan.id, r]));
}

/** The plan ids among cart or checkout lines. */
export const planIdsOf = (lines: readonly { sellingPlanId?: string | null }[]) => lines.flatMap((l) => (l.sellingPlanId ? [l.sellingPlanId] : []));

/** Of these variants, those the group offers (directly or through their product): what a cart line's plan must be offered on. */
export async function offeredOn(db: Queryable, orgId: string, groupIds: readonly string[], variantIds: readonly string[]): Promise<Set<string>> {
  if (!groupIds.length || !variantIds.length) return new Set();
  const { rows } = await db.execute<{ gid: string; vid: string }>(sql`
    select g.group_id as gid, v.id as vid
    from base.cm__variants v
    join lateral (
      select gv.group_id from base.cm__selling_plan_group_variants gv where gv.org_id = v.org_id and gv.variant_id = v.id
      union
      select gp.group_id from base.cm__selling_plan_group_products gp where gp.org_id = v.org_id and gp.product_id = v.product_id
    ) g on true
    where v.org_id = ${orgId} and v.id = any(${sql.param([...new Set(variantIds)])}::uuid[]) and g.group_id = any(${sql.param([...new Set(groupIds)])}::uuid[])`);
  return new Set(rows.map((r) => `${r.gid}:${r.vid}`));
}

/** What a cart change needs to know about selling plans: the plans it names (by gid) or already carries (by id), and which variants each is offered on. */
export type PlanContext = { byGid: Map<string, PlanInfo>; byId: Map<string, PlanInfo>; offered: Set<string> };
export const noPlans = (): PlanContext => ({ byGid: new Map(), byId: new Map(), offered: new Set() });

export async function planContext(db: Queryable, orgId: string, carried: readonly string[], gids: readonly string[], variantIds: readonly string[]): Promise<PlanContext> {
  if (!carried.length && !gids.length) return noPlans();
  const legacy = [...new Set(gids.flatMap((g) => /^gid:\/\/shopify\/SellingPlan\/([1-9]\d{0,18})$/.exec(g)?.[1] ?? []))];
  const rows = await plansByKey(db, orgId, [...new Set(carried)], legacy);
  const byId = new Map(rows.map((r) => [r.plan.id, r]));
  const byGid = new Map(rows.map((r) => [gid("SellingPlan", r.plan.legacyId), r]));
  return { byGid, byId, offered: await offeredOn(db, orgId, rows.map((r) => r.group.id), variantIds) };
}
