import { and, eq, inArray, or } from "drizzle-orm";
import { userError } from "../admin/input.ts";
import { variants } from "../db/schema.ts";
import { profileState } from "../fulfillment/delivery-configuration.ts";
import { shownBody } from "../governance/run.ts";
import { minorAsNumber } from "../money/money.ts";
import { catalogSnapshot, completedJob } from "./catalog-lifecycle.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { resolveDeliveryNode } from "./delivery-profiles.ts";
import { adminGid, parseMoneyToMinor, parseTypedGid, weightToGrams } from "./gids.ts";
import { mapWriteError, runGoverned } from "./mutations.ts";

type Money = { amount: unknown; currencyCode: string };
type Weight = { value: number; unit: string };
type Condition<T> = { operator?: string | null; criteria?: T | null };
type Method = {
  name?: string | null; active?: boolean | null; rateDefinition?: { price: Money } | null;
  priceConditionsToCreate?: Condition<Money>[] | null; weightConditionsToCreate?: Condition<Weight>[] | null;
};
type Country = {
  code?: string | null; restOfWorld?: boolean | null; includeAllProvinces?: boolean | null;
  provinces?: { code: string }[] | null;
};
type Zone = { name?: string | null; countries?: Country[] | null; methodDefinitionsToCreate?: Method[] | null };
type Group = { id?: string | null; zonesToCreate?: Zone[] | null };
type Profile = {
  name?: string | null; variantsToAssociate?: string[] | null; variantsToDissociate?: string[] | null;
  locationGroupsToCreate?: Group[] | null; locationGroupsToUpdate?: Group[] | null;
};

function invalid(message: string): never {
  throw userError(400, ["profile"], message, "INVALID");
}

function profileId(id: string) {
  const key = parseTypedGid(id, "DeliveryProfile");
  if (key?.kind !== "uuid") throw userError(400, ["id"], "Give a delivery profile ID.", "INVALID");
  return key.id;
}

async function variantChanges(ctx: AdminGraphqlCtx, profile: Profile) {
  const add = profile.variantsToAssociate ?? [];
  const remove = profile.variantsToDissociate ?? [];
  if (!add.length && !remove.length) return { associate: [], dissociate: [] };
  if (add.length > 250 || remove.length > 250) invalid("Provide at most 250 variants per list.");
  const keys = [...add, ...remove].map(id => parseTypedGid(id, "ProductVariant") ?? invalid("Give product variant IDs."));
  const rows = await ctx.db.select({ id: variants.id, legacy: variants.legacyId }).from(variants).where(and(
    eq(variants.orgId, ctx.orgId), or(
      inArray(variants.id, keys.flatMap(k => k.kind === "uuid" ? [k.id] : [])),
      inArray(variants.legacyId, keys.flatMap(k => k.kind === "legacy" ? [k.legacyId] : [])),
    ),
  ));
  if (rows.length !== keys.length) invalid("Give distinct variants from this shop.");
  const uuids = new Map(rows.map(row => [row.legacy, row.id]));
  const ids = keys.map(k => k.kind === "uuid" ? k.id : uuids.get(k.legacyId)!);
  return { associate: ids.slice(0, add.length), dissociate: ids.slice(add.length) };
}

function price(input: Money, currency: string) {
  const value = parseMoneyToMinor(input.amount, currency);
  if (input.currencyCode !== currency || value === null || value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    invalid("Give a nonnegative price in " + currency + ".");
  }
  return minorAsNumber(value);
}

function bounds<T>(rules: Condition<T>[], convert: (value: T) => number) {
  let min, max;
  for (const { operator, criteria } of rules) {
    if (!criteria) invalid("Give a condition value.");
    if (operator === "GREATER_THAN_OR_EQUAL_TO" && min === undefined) min = convert(criteria);
    else if (operator === "LESS_THAN_OR_EQUAL_TO" && max === undefined) max = convert(criteria);
    else invalid("Give at most one inclusive lower and upper bound.");
  }
  if (min !== undefined && max !== undefined && min > max) invalid("The minimum exceeds the maximum.");
  return { min, max };
}

function rate(method: Method, currency: string) {
  const name = method.name?.trim();
  if (!name || !method.rateDefinition) invalid("Give a delivery method name and rate.");
  const prices = method.priceConditionsToCreate ?? [];
  const weights = method.weightConditionsToCreate ?? [];
  if (prices.length && weights.length) invalid("A method can use price or weight conditions.");
  const subtotal = bounds(prices, value => price(value, currency));
  const mass = bounds(weights, ({ value, unit }) => {
    const grams = weightToGrams(value, unit);
    if (value < 0 || grams > 2147483647) invalid("Give a weight in range.");
    return grams;
  });
  return {
    name, active: method.active ?? true, amountMinor: price(method.rateDefinition.price, currency),
    kind: prices.length ? "price" : weights.length ? "weight" : "flat",
    minSubtotalMinor: subtotal.min ?? null, maxSubtotalMinor: subtotal.max ?? null,
    minWeightGrams: mass.min ?? null, maxWeightGrams: mass.max ?? null,
  };
}

function newZones(profile: Profile, id: string | undefined, currency: string) {
  const create = profile.locationGroupsToCreate ?? [];
  const update = profile.locationGroupsToUpdate ?? [];
  if (create.length + update.length === 0) return [];
  if (id ? create.length || update.length !== 1 || update[0].id !== adminGid("DeliveryLocationGroup", id)
    : update.length || create.length !== 1 || create[0].id != null) {
    invalid("Create one location group with the profile or update its existing group by ID.");
  }
  const zones = (id ? update : create)[0].zonesToCreate ?? [];
  if (!zones.length || zones.length > 250) invalid("Give 1 to 250 zones to create.");
  return zones.map(zone => {
    const name = zone.name?.trim();
    if (!name || !zone.countries?.length || zone.countries.length > 250) invalid("Give a name and 1 to 250 countries per zone.");
    const regions: string[] = [];
    const countries = zone.countries.map(country => {
      const provinces = country.provinces ?? [];
      if (country.restOfWorld) {
        if (country.code || provinces.length) invalid("Rest of world cannot specify a country or provinces.");
        return "*";
      }
      if (!country.code || !/^[A-Z]{2}$/.test(country.code)) invalid("Give a country code.");
      if (country.includeAllProvinces && provinces.length) invalid("Choose all provinces or a list.");
      if (country.includeAllProvinces === false && !provinces.length) invalid("Select provinces.");
      for (const province of provinces) regions.push(country.code + "-" + province.code.toUpperCase());
      return country.code;
    });
    if (new Set(countries).size !== countries.length || new Set(regions).size !== regions.length) invalid("Duplicate country or province.");
    if (regions.length && countries.some(code => !regions.some(region => region.startsWith(code + "-")))) {
      invalid("Separate province-specific destinations from whole countries.");
    }
    if (countries.includes("*") && countries.length !== 1) invalid("Put rest of world in its own zone.");
    const methods = zone.methodDefinitionsToCreate ?? [];
    if (methods.length > 250) invalid("Give at most 250 methods per zone.");
    return { name, countries, regions, rates: methods.map(method => rate(method, currency)) };
  });
}

async function configure(_parent: unknown, args: { id?: string; profile: Profile }, ctx: AdminGraphqlCtx) {
  const field = ["profile"];
  const action = "cm.shipping_profile.configure";
  try {
    const params = await catalogSnapshot(ctx, action, args, async () => {
      const id = args.id === undefined ? undefined : profileId(args.id);
      const name = args.profile.name?.trim();
      if (!name && (!id || args.profile.name != null)) invalid("Give a profile name.");
      const change = await variantChanges(ctx, args.profile);
      const state = await profileState(ctx.db, ctx.orgId, id, change);
      const zones = newZones(args.profile, id, state.currency);
      return { ...(id && { id }), snapshot: state.snapshot, body: { ...(name && { name }), ...change, zones } };
    });
    const ran = await runGoverned(ctx, action, params, { field });
    if (!ran.ok) return { profile: null, userErrors: ran.userErrors };
    const saved = shownBody(ran.result) as { id: string };
    ctx.memo.clear();
    const profile = await resolveDeliveryNode(ctx, "DeliveryProfile", adminGid("DeliveryProfile", saved.id));
    return { profile, userErrors: [] };
  } catch (error) {
    const userErrors = mapWriteError(error, field);
    if (!userErrors) throw error;
    return { profile: null, userErrors };
  }
}

export const deliveryProfileMutationResolvers = {
  deliveryProfileCreate: configure,
  deliveryProfileUpdate: configure,
  async deliveryProfileRemove(_parent: unknown, args: { id: string }, ctx: AdminGraphqlCtx) {
    const field = ["id"];
    const action = "cm.shipping_profile.delete";
    try {
      const params = await catalogSnapshot(ctx, action, args, async () => {
        const id = profileId(args.id);
        if (id === ctx.orgId) invalid("The general profile cannot be removed.");
        const state = await profileState(ctx.db, ctx.orgId, id, { associate: [], dissociate: [] });
        if (state.profile!.general) invalid("The general profile cannot be removed.");
        return { id, expectedVersion: state.profile!.version, snapshot: state.snapshot };
      });
      const ran = await runGoverned(ctx, action, params, { field });
      if (!ran.ok) return { job: null, userErrors: ran.userErrors };
      ctx.memo.clear();
      return { job: completedJob(ran.request.id), userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, field);
      if (!userErrors) throw error;
      return { job: null, userErrors };
    }
  },
};
