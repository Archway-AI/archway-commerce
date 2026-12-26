import { and, asc, count, desc, eq, exists, inArray, notExists } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { products, shippingProfiles, shippingProfileProducts as members, shippingRates, shippingZones, variants } from "../db/schema.ts";
import { iso, money } from "../format.ts";
import type { ProfileRow } from "../fulfillment/profiles.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { paginate, paginateInSql, type PageArgs } from "./paging.ts";
import { loadShopRow, productNode, variantNode } from "./queries.ts";

type Zone = typeof shippingZones.$inferSelect;
type Rate = typeof shippingRates.$inferSelect;
type Product = typeof products.$inferSelect;

// The native general profile exists even before it has been named. Reading it
// must never create a row. In that case its identity and creation date are the shop's.
function directory(ctx: AdminGraphqlCtx) {
  return once(ctx, "shipping:directory", async () => {
    const rows = await ctx.db.select().from(shippingProfiles).where(eq(shippingProfiles.orgId, ctx.orgId))
      .orderBy(desc(shippingProfiles.isDefault), asc(shippingProfiles.name), asc(shippingProfiles.id));
    if (!rows.some(row => row.isDefault)) {
      const shop = await loadShopRow(ctx);
      if (shop) rows.unshift({
        orgId: ctx.orgId, id: ctx.orgId, isDefault: true, name: "General", createdAt: shop.createdAt, updatedAt: shop.createdAt, version: 0,
      });
    }
    return rows;
  });
}

function itemNode(ctx: AdminGraphqlCtx, product: Product) {
  return {
    __typename: "DeliveryProfileItem", id: adminGid("DeliveryProfileItem", product.id),
    product: () => productNode(ctx, product),
    variants: (args: PageArgs) => paginateInSql(ctx.db, variants, "DeliveryProfileItemVariant",
      and(eq(variants.orgId, ctx.orgId), eq(variants.productId, product.id))!, undefined,
      { columns: [variants.position, variants.id] }, args, row => variantNode(ctx, row, product)),
  };
}

function methodNode(zone: Zone, rate: Rate, currency: string) {
  if (rate.freeOverMinor !== null) throw new GraphQLError("A rate with a native free-shipping threshold cannot be represented as one delivery method.");
  const price = (value: bigint) => ({ __typename: "MoneyV2", ...money(value, currency) });
  const weight = (value: number) => ({ __typename: "Weight", value, unit: "GRAMS" });
  const from = "GREATER_THAN_OR_EQUAL_TO", to = "LESS_THAN_OR_EQUAL_TO";
  const methodConditions = [];
  if (rate.minWeightGrams !== null) methodConditions.push({ field: "TOTAL_WEIGHT", operator: from, conditionCriteria: weight(rate.minWeightGrams) });
  if (rate.maxWeightGrams !== null) methodConditions.push({ field: "TOTAL_WEIGHT", operator: to, conditionCriteria: weight(rate.maxWeightGrams) });
  if (rate.minSubtotalMinor !== null) methodConditions.push({ field: "TOTAL_PRICE", operator: from, conditionCriteria: price(rate.minSubtotalMinor) });
  if (rate.maxSubtotalMinor !== null) methodConditions.push({ field: "TOTAL_PRICE", operator: to, conditionCriteria: price(rate.maxSubtotalMinor) });
  return {
    __typename: "DeliveryMethodDefinition", id: adminGid("DeliveryMethodDefinition", rate.id),
    name: rate.name, active: zone.active && rate.active, methodConditions,
    rateProvider: { __typename: "DeliveryRateDefinition", id: adminGid("DeliveryRateDefinition", rate.id), price: price(rate.amountMinor) },
  };
}

function zoneNode(zone: Zone) {
  return {
    __typename: "DeliveryZone", id: adminGid("DeliveryZone", zone.id), name: zone.name,
    countries: zone.countries.map(country => ({
      code: { restOfWorld: country === "*", countryCode: country === "*" ? null : country },
      provinces: zone.regions.filter(key => key.startsWith(country + "-")).map(key => ({ code: key.slice(3) })),
    })),
  };
}

type Methods = PageArgs & { type?: string | null; eligible?: boolean | null; sortKey?: string | null };

function zoneGroup(zone: Zone, rates: Rate[], currency: string) {
  return {
    zone: zoneNode(zone),
    methodDefinitionCounts: { participantDefinitionsCount: 0, rateDefinitionsCount: rates.length },
    methodDefinitions: (args: Methods) => {
      if (args.sortKey === "CREATED_AT") throw new GraphQLError("Delivery method creation dates are unavailable.");
      const selected = args.type === "PARTICIPANT" ? [] : rates.filter(rate => args.eligible == null || (zone.active && rate.active) === args.eligible);
      return paginate("DeliveryMethodDefinition", selected, rate => rate.id, args, rate => methodNode(zone, rate, currency));
    },
  };
}

function shippingRules(ctx: AdminGraphqlCtx) {
  return once(ctx, "shipping:rules", async () => {
    const zones = await ctx.db.select().from(shippingZones).where(eq(shippingZones.orgId, ctx.orgId))
      .orderBy(asc(shippingZones.position), asc(shippingZones.id));
    const rates = await ctx.db.select().from(shippingRates)
      .where(and(eq(shippingRates.orgId, ctx.orgId), inArray(shippingRates.zoneId, zones.map(zone => zone.id)))).orderBy(shippingRates.id);
    const byZone = Map.groupBy(rates, rate => rate.zoneId);
    const currency = (await loadShopRow(ctx))!.currency.trim();
    return { zones, rates, byZone, currency };
  });
}

function locationGroup(profile: ProfileRow) {
  return { __typename: "DeliveryLocationGroup", id: adminGid("DeliveryLocationGroup", profile.id) };
}

export function deliveryProfileNode(ctx: AdminGraphqlCtx, profile: ProfileRow) {
  const scope = (productId: typeof products.id | typeof variants.productId) => {
    const link = ctx.db.select({ id: members.productId }).from(members)
      .where(and(eq(members.orgId, ctx.orgId), eq(members.productId, productId), profile.isDefault ? undefined : eq(members.profileId, profile.id)));
    return profile.isDefault ? notExists(link) : exists(link);
  };
  const zones = async () => {
    const data = await shippingRules(ctx);
    return data.zones.filter(zone => zone.profileId === profile.id || (profile.isDefault && zone.profileId === null));
  };
  return {
    __typename: "DeliveryProfile", id: adminGid("DeliveryProfile", profile.id), name: profile.name,
    default: profile.isDefault, version: profile.version, createdAt: iso(profile.createdAt),
    productVariantsCount: async () => {
      const [row] = await ctx.db.select({ count: count() }).from(variants).where(and(eq(variants.orgId, ctx.orgId), scope(variants.productId)));
      return { count: row.count, precision: "EXACT" };
    },
    profileItems: (args: PageArgs) => paginateInSql(ctx.db, products, "DeliveryProfileItem",
      and(eq(products.orgId, ctx.orgId), scope(products.id))!, undefined, { columns: [products.legacyId] }, args, p => itemNode(ctx, p)),
    zoneCountryCount: async () => new Set((await zones()).flatMap(z => z.countries)).size,
    activeMethodDefinitionsCount: async () => {
      const data = await shippingRules(ctx);
      return (await zones()).reduce((n, z) => n + (z.active ? data.byZone.get(z.id)?.filter(r => r.active).length ?? 0 : 0), 0);
    },
    profileLocationGroups: ({ locationGroupId }: { locationGroupId?: string | null }) => {
      const group = locationGroup(profile);
      if (locationGroupId != null && locationGroupId !== group.id) return [];
      return [{
        locationGroup: group,
        locationGroupZones: async (args: PageArgs) => {
          const data = await shippingRules(ctx);
          return paginate("DeliveryLocationGroupZone", await zones(), z => z.id, args, z => zoneGroup(z, data.byZone.get(z.id) ?? [], data.currency));
        },
      }];
    },
  };
}

export async function resolveDeliveryNode(ctx: AdminGraphqlCtx, type: string, id: string) {
  const key = parseTypedGid(id, type);
  if (key?.kind !== "uuid") return null;
  if (type === "DeliveryProfile" || type === "DeliveryLocationGroup") {
    const row = (await directory(ctx)).find(profile => profile.id === key.id);
    if (!row) return null;
    return type === "DeliveryProfile" ? deliveryProfileNode(ctx, row) : locationGroup(row);
  }
  if (type === "DeliveryProfileItem") {
    const [product] = await ctx.db.select().from(products).where(and(eq(products.orgId, ctx.orgId), eq(products.id, key.id)));
    return product ? itemNode(ctx, product) : null;
  }
  const { zones, rates, currency } = await shippingRules(ctx);
  if (type === "DeliveryZone") {
    const zone = zones.find(z => z.id === key.id);
    return zone ? zoneNode(zone) : null;
  }
  const rate = rates.find(r => r.id === key.id);
  const zone = zones.find(z => z.id === rate?.zoneId);
  if (!rate || !zone) return null;
  const method = methodNode(zone, rate, currency);
  return type === "DeliveryRateDefinition" ? method.rateProvider : method;
}

export const deliveryProfileQueryResolvers = {
  deliveryProfile: (_parent: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) => resolveDeliveryNode(ctx, "DeliveryProfile", id),
  async deliveryProfiles(_parent: unknown, args: PageArgs, ctx: AdminGraphqlCtx) {
    // Commerce has only merchant-owned profiles.
    return paginate("DeliveryProfile", await directory(ctx), p => p.id, args, p => deliveryProfileNode(ctx, p));
  },
};
