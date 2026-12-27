// What the engine needs that lives in the database: the shop's tax and shipping settings, its automatic discounts, and who the shopper is.
// One place reads the tables; src/cart/pricing.ts and the checkout take the answer.
import { localDeliveryRates } from "../fulfillment/local-delivery.ts";
import { expand } from "../apps/scopes.ts";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { prepared } from "../db/prepared.ts";
import type { Queryable } from "../db/client.ts";
import { allColumns, packRow, unpackRow } from "../db/packed-rows.ts";
import { appInstallations, apps, cartTransforms, cartValidations, customerTokens, customers, deliveryCustomizations, discountCodes, orderDiscounts, orders, paymentCustomizations, shippingRates, shippingZones, shopFunctions, shops, subscriptionContracts, subscriptionDiscounts } from "../db/schema.ts";
import type { Unpacked } from "../db/packed-rows.ts";
import type { EnabledDiscountFunction } from "../functions/apply.ts";
import { cardsByApplicationKeys, spendable } from "../giftcards/store.ts";
import type { EngineDiscount, EngineRate, EngineRequest } from "./engine.ts";
import { loadPresentment, readMarket } from "../markets/store.ts";
import type { Market, Presentment, RateMemo } from "../markets/store.ts";

export type DiscountRow = typeof discountCodes.$inferSelect;
const seconds = (date: Date | null) => (date ? Math.floor(date.getTime() / 1000) : null);

/** A stored discount as the engine reads it. */
export function discountToEngine(row: DiscountRow): EngineDiscount {
  return {
    id: row.id,
    title: row.title ?? row.code ?? "",
    method: row.method,
    code: row.code,
    kind: row.kind,
    class: row.class,
    combinesWith: { product: row.combinesWithProduct, order: row.combinesWithOrder, shipping: row.combinesWithShipping },
    // percent_off is numeric(5,2): "12.50" is 1250 basis points.
    basisPoints: row.percentOff === null ? 0 : Math.round(Number(row.percentOff) * 100),
    amountMinor: row.amountOffMinor,
    currency: row.currency,
    appliesTo: row.appliesTo,
    productIds: row.productIds,
    collectionIds: row.collectionIds,
    customerIds: row.customerIds,
    minimumSubtotalMinor: row.minSubtotalMinor,
    minimumQuantity: row.minQuantity,
    oncePerCustomer: row.oncePerCustomer,
    usageLimit: row.usageLimit,
    usedCount: row.usedCount,
    active: row.active,
    startsAt: seconds(row.startsAt),
    endsAt: seconds(row.endsAt),
    buyQuantity: row.buyQuantity ?? 0,
    getQuantity: row.getQuantity ?? 0,
    getAppliesTo: row.getAppliesTo,
    getProductIds: row.getProductIds,
    getCollectionIds: row.getCollectionIds,
    maxShippingMinor: row.maxShippingMinor,
    countries: row.countries,
  };
}

export type VerifiedCustomer = {
  id: string;
  legacyId: bigint;
  email: string;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  acceptsMarketing: boolean;
  tags: string[];
  numberOfOrders?: number;
  createdAt: Date;
  updatedAt: Date;
};

export type PricingInputs = {
  automatic: EngineDiscount[];
  /** Enabled functions inside their schedule window, every target: src/functions/apply.ts runs each where its target belongs. */
  functions: EnabledDiscountFunction[];
  customer: NonNullable<EngineRequest["customer"]>;
  verifiedCustomer?: VerifiedCustomer | null;
  shipping: NonNullable<EngineRequest["shipping"]>;
  destination: { country: string; region?: string | null };
  taxMode: "none" | "stripe_tax";
  taxExemptCustomerId: string | null;
  shopCountry: string;
  /** The shop's currency. The shop's prices (variants, discounts, shipping rates) are in it; the cart's `currency` is the market's. */
  shopCurrency: string;
  /** What the cart's market sells at (db/0283_markets.sql), or null when the cart sells in the shop's own market: nothing is converted then. */
  presentment: Presentment | null;
  /** Prices already include tax: the market's tax_inclusive, or the shop's prices_include_tax when the cart has no market (db/0858). */
  taxInclusive: boolean;
  shopTimeZone: string;
  shopDomain?: string | null;
  /** The gift cards on the cart that can pay now (switched on, not expired, with money, in the cart's currency), in the order entered. */
  giftCards: { id: string; applicationKey: string; legacyId: bigint; lastCharacters: string; balanceMinor: bigint }[];
  revokedGiftCardKeys: Set<string>;
};

const DISCOUNT_FUNCTION_FIELDS = {
  id: shopFunctions.id,
  handle: shopFunctions.handle,
  title: shopFunctions.title,
  target: shopFunctions.target,
  exportName: shopFunctions.exportName,
  inputQuery: shopFunctions.inputQuery,
  wasmBytes: shopFunctions.wasmBytes,
  discountClasses: shopFunctions.discountClasses,
  combinesWithProduct: shopFunctions.combinesWithProduct,
  combinesWithOrder: shopFunctions.combinesWithOrder,
  combinesWithShipping: shopFunctions.combinesWithShipping,
  configuration: shopFunctions.configuration,
};

const CART_TRANSFORM_FIELDS = {
  ...DISCOUNT_FUNCTION_FIELDS,
  transformId: cartTransforms.id,
  appId: cartTransforms.appId,
  appLegacyId: apps.legacyId,
  installationId: cartTransforms.installationId,
  grantedScopes: appInstallations.grantedScopes,
  blockOnFailure: cartTransforms.blockOnFailure,
  metafields: cartTransforms.metafields,
};

function registrationFields(table: typeof deliveryCustomizations | typeof paymentCustomizations | typeof cartValidations) {
  return {
    functionId: table.functionId,
    title: table.title,
    id: table.id,
    appId: table.appId,
    appLegacyId: apps.legacyId,
    installationId: table.installationId,
    grantedScopes: appInstallations.grantedScopes,
    metafields: table.metafields,
  };
}

const registrations = {
  delivery: {
    table: deliveryCustomizations, fields: registrationFields(deliveryCustomizations),
    installation: shopFunctions.deliveryInstallationId,
    eligible: sql`cm__functions.target = 'cart.delivery-options.transform.run' and 'write_delivery_customizations' = any(cm__app_installations.granted_scopes)`,
  },
  payment: {
    table: paymentCustomizations, fields: registrationFields(paymentCustomizations),
    installation: shopFunctions.paymentInstallationId,
    eligible: sql`cm__functions.target = 'cart.payment-methods.transform.run' and 'write_payment_customizations' = any(cm__app_installations.granted_scopes)`,
  },
  validation: {
    table: cartValidations, fields: { ...registrationFields(cartValidations), blockOnFailure: cartValidations.blockOnFailure },
    installation: shopFunctions.validationInstallationId,
    eligible: sql`cm__functions.target = 'cart.validations.generate.run' and 'write_validations' = any(cm__app_installations.granted_scopes)`,
  },
};
type RegistrationKind = keyof typeof registrations;

function toEnabledFunction(row: Unpacked<typeof DISCOUNT_FUNCTION_FIELDS>): EnabledDiscountFunction {
  return {
    id: row.id,
    handle: row.handle,
    title: row.title,
    target: row.target,
    exportName: row.exportName,
    inputQuery: row.inputQuery,
    wasmBytes: row.wasmBytes,
    discountClasses: row.discountClasses,
    combinesWith: {
      product: row.combinesWithProduct,
      order: row.combinesWithOrder,
      shipping: row.combinesWithShipping,
    },
    configuration: row.configuration ?? null,
  };
}

function toCartTransform(row: Unpacked<typeof CART_TRANSFORM_FIELDS>): EnabledDiscountFunction {
  return {
    ...toEnabledFunction(row),
    cartTransform: {
      id: row.transformId,
      appId: row.appId,
      appLegacyId: String(row.appLegacyId),
      installationId: row.installationId,
      canReadCustomers: expand(row.grantedScopes).has("read_customers"),
      blockOnFailure: row.blockOnFailure,
      metafields: row.metafields,
    },
  };
}

type RegistrationRows = { modules: (string | null)[][] | null; registrations: (string | null)[][] | null };

// Read each deployed module once, even when 25 registrations point to it. Apply live
// grants, time windows and owner checks within the same snapshot as the cart prices.
function registrationQuery(kind: RegistrationKind) {
  const { table, fields, installation, eligible } = registrations[kind];
  return sql`(
    with active_registrations as (
      select cm__functions.id as function_id, ${table.id}, ${table.createdAt},
        ${packRow(fields)} as registration
      from ${table}
      join base.cm__functions on cm__functions.org_id = ${table.orgId} and cm__functions.app_id = ${table.appId}
        and cm__functions.id = ${table.functionId} and ${installation} = ${table.installationId}
      join base.cm__app_installations on cm__app_installations.org_id = ${table.orgId}
        and cm__app_installations.app_id = ${table.appId} and cm__app_installations.id = ${table.installationId}
      join base.cm__apps on cm__apps.org_id = cm__app_installations.org_id and cm__apps.id = cm__app_installations.app_id
      where ${table.orgId} = $1 and ${table.enabled} and ${table.deletedAt} is null
        and cm__app_installations.uninstalled_at is null and ${eligible}
        and (starts_at is null or starts_at <= $2) and (ends_at is null or ends_at > $2)
    )
    select json_build_object(
      'modules', (select json_agg(${packRow(DISCOUNT_FUNCTION_FIELDS)}) from base.cm__functions
        where org_id = $1 and id in (select function_id from active_registrations)),
      'registrations', (select json_agg(registration order by created_at, id) from active_registrations)
    )
  )`;
}

function registeredFunctions(rows: RegistrationRows | null, kind: RegistrationKind): EnabledDiscountFunction[] {
  if (!rows?.registrations) return [];
  const modules = new Map((rows.modules ?? []).map(values => {
    const fn = toEnabledFunction(unpackRow(DISCOUNT_FUNCTION_FIELDS, values));
    return [fn.id, fn];
  }));
  return rows.registrations.map(values => {
    const row = kind === "validation"
      ? unpackRow(registrations.validation.fields, values)
      : { ...unpackRow(registrations[kind].fields, values), blockOnFailure: undefined };
    const fn = modules.get(row.functionId);
    if (!fn) throw new Error(`Missing deployed ${kind} module in pricing snapshot`);
    const settings = {
      id: row.id,
      appId: row.appId,
      appLegacyId: String(row.appLegacyId),
      installationId: row.installationId,
      canReadCustomers: expand(row.grantedScopes).has("read_customers"),
      metafields: row.metafields,
    };
    if (kind === "delivery") return { ...fn, title: row.title, deliveryCustomization: settings };
    return row.blockOnFailure === undefined
      ? { ...fn, title: row.title, paymentCustomization: settings }
      : { ...fn, title: row.title, validation: { ...settings, blockOnFailure: row.blockOnFailure } };
  });
}

const SHOP_FIELDS = { shopDomain: shops.myshopifyDomain, country: shops.country, currency: shops.currency, flat: shops.flatShippingMinor, taxMode: shops.taxMode, pricesIncludeTax: shops.pricesIncludeTax, timeZone: shops.ianaTimezone };
const ZONE_FIELDS = allColumns(shippingZones);
const RATE_FIELDS = allColumns(shippingRates);
const DISCOUNT_FIELDS = allColumns(discountCodes);

/**
 * The shop's own pricing settings in one statement, so one snapshot: its row, its active shipping zones and rates, its automatic discounts that have
 * not ended, and its enabled functions (payment registrations only at checkout) that are inside their schedule window at `now` (in activation order for transforms, creation order for other targets). Each list keeps the rows and order its own select returned (packed-rows.ts).
 */
type ShopPricing = Record<"shop" | "zones" | "rates" | "automatic" | "functions" | "transforms", (string | null)[][]> & {
  delivery_customizations: RegistrationRows;
  payment_customizations: RegistrationRows | null;
  validations: RegistrationRows;
  known: string | null; profiled: [productId: string, profileId: string][]; general: string | null };
// db/0831: `profiled` is the cart's products that are in a custom shipping profile, and `general` the row naming the general profile, if any. Both
// ride in the same statement, so a shop with no profiles (or a cart in none) costs no statement more than before.
const readPricing = prepared<[orgId: string, now: Date, email: string | null, variantIds: string[], paymentCustomizations: boolean], ShopPricing>(
  "shop_pricing_with_deliveries", sql`select
    coalesce((select json_agg(${packRow(SHOP_FIELDS)}) from base.cm__shops where org_id = $1), '[]') as shop,
    coalesce((select json_agg(${packRow(ZONE_FIELDS)}) from base.cm__shipping_zones where org_id = $1 and active), '[]') as zones,
    coalesce((select json_agg(${packRow(RATE_FIELDS)}) from base.cm__shipping_rates where org_id = $1 and active), '[]') as rates,
    coalesce((select json_agg(${packRow(DISCOUNT_FIELDS)}) from base.cm__discount_codes
      where org_id = $1 and method = 'automatic' and active and (ends_at is null or ends_at > $2)), '[]') as automatic,
    coalesce((select json_agg(${packRow(DISCOUNT_FUNCTION_FIELDS)} order by created_at, id) from base.cm__functions
      where org_id = $1 and enabled and target <> 'cart.transform.run' and delivery_installation_id is null and payment_installation_id is null and validation_installation_id is null and (starts_at is null or starts_at <= $2) and (ends_at is null or ends_at > $2)), '[]') as functions,
    coalesce((select json_agg(${packRow(CART_TRANSFORM_FIELDS)} order by cm__cart_transforms.created_at, cm__cart_transforms.id)
      from base.cm__cart_transforms
      join base.cm__functions on cm__functions.org_id = cm__cart_transforms.org_id
        and cm__functions.app_id = cm__cart_transforms.app_id and cm__functions.id = cm__cart_transforms.function_id
      join base.cm__app_installations on cm__app_installations.org_id = cm__cart_transforms.org_id
        and cm__app_installations.app_id = cm__cart_transforms.app_id and cm__app_installations.id = cm__cart_transforms.installation_id
      join base.cm__apps on cm__apps.org_id = cm__cart_transforms.org_id and cm__apps.id = cm__cart_transforms.app_id
      where cm__cart_transforms.org_id = $1 and cm__functions.target = 'cart.transform.run' and cm__functions.enabled
        and cm__app_installations.uninstalled_at is null and 'write_cart_transforms' = any(cm__app_installations.granted_scopes)
        and (starts_at is null or starts_at <= $2) and (ends_at is null or ends_at > $2)), '[]') as transforms,
    ${registrationQuery("delivery")} as delivery_customizations,
    case when $5::boolean then ${registrationQuery("payment")} end as payment_customizations,
    ${registrationQuery("validation")} as validations,
    (select id from base.cm__customers where org_id = $1 and email = $3 limit 1) as known,
    coalesce((select json_agg(json_build_array(spp.product_id, spp.profile_id) order by spp.product_id) from base.cm__shipping_profile_products spp
      join base.cm__shipping_profiles sp on sp.org_id = spp.org_id and sp.id = spp.profile_id and not sp.is_default
      where spp.org_id = $1 and spp.product_id in (select v.product_id from base.cm__variants v where v.org_id = $1 and v.id = any($4::uuid[]))), '[]') as profiled,
    (select id from base.cm__shipping_profiles where org_id = $1 and is_default) as general`);

const usedDiscounts = prepared<[orgId: string, customerId: string], { id: string }>("pricing_customer_discounts", sql`
  select distinct d.discount_code_id as id from ${orderDiscounts} d
    inner join ${orders} o on o.org_id = d.org_id and o.id = d.order_id
    where o.org_id = $1 and d.org_id = $1 and o.customer_id = $2 and o.status <> 'cancelled' and d.discount_code_id is not null
  union
  select distinct d.discount_code_id as id from ${subscriptionDiscounts} d
    inner join ${subscriptionContracts} c on c.org_id = d.org_id and c.id = d.contract_id
    where d.org_id = $1 and c.customer_id = $2 and d.committed_at is not null`);

async function loadShopPricing(db: Queryable, orgId: string, now: Date, email: string | null, variantIds: readonly string[], includePayments: boolean) {
  const [row] = await readPricing(db, orgId, now, email || null, [...variantIds], includePayments);
  return {
    known: row.known,
    profiled: row.profiled,
    general: row.general,
    shop: row.shop.map((r) => unpackRow(SHOP_FIELDS, r))[0],
    zones: row.zones.map((r) => unpackRow(ZONE_FIELDS, r)),
    rates: row.rates.map((r) => unpackRow(RATE_FIELDS, r)),
    automatic: row.automatic.map((r) => unpackRow(DISCOUNT_FIELDS, r)),
    functions: [
      ...row.functions.map(r => toEnabledFunction(unpackRow(DISCOUNT_FUNCTION_FIELDS, r))),
      ...row.transforms.map(r => toCartTransform(unpackRow(CART_TRANSFORM_FIELDS, r))),
      ...registeredFunctions(row.delivery_customizations, "delivery"),
      ...registeredFunctions(row.payment_customizations, "payment"),
      ...registeredFunctions(row.validations, "validation"),
    ],
  };
}

/**
 * What a caller already read in this transaction, so it is not read again: the shop's markets and the rates read so far (src/markets/store.ts).
 * `discountRows` is filled with the stored row of every automatic discount read here, by id, for a caller that records what it applied.
 */
export type PricingReads = { paymentCustomizations?: boolean; markets?: Market[]; rates?: RateMemo; discountRows?: Map<string, DiscountRow> };

/** Loads the engine's inputs for a cart. Pass a transaction to read at the same snapshot as the cart. */
export async function loadPricingInputs(db: Queryable, orgId: string, cart: { buyerEmail: string | null; verifiedCustomerId?: string | null; verifiedSessionId?: string | null; buyerCountry: string | null; deliveryAddress: { countryCode: string; provinceCode?: string | null; zip?: string | null } | null; currency?: string; giftCardKeys?: string[]; marketId?: string | null }, now = new Date(), variantIds: readonly string[] = [], sessionNow = now, reads: PricingReads = {}): Promise<PricingInputs> {
  const { shop, zones, rates, automatic, functions, known, profiled, general } = await loadShopPricing(db, orgId, now, cart.buyerEmail, variantIds, reads.paymentCustomizations === true);
  if (!shop) throw new Error(`Shop ${orgId} does not exist`);
  for (const row of automatic) reads.discountRows?.set(row.id, row);

  const engineRate = (r: typeof shippingRates.$inferSelect): EngineRate => ({
    id: r.id, name: r.name, kind: r.kind, amountMinor: r.amountMinor, position: r.position,
    minWeightGrams: r.minWeightGrams, maxWeightGrams: r.maxWeightGrams, minSubtotalMinor: r.minSubtotalMinor, maxSubtotalMinor: r.maxSubtotalMinor, freeOverMinor: r.freeOverMinor,
  });

  // `customer.id` is what customer-only discounts match, so it is set only for a customer the cart is verifiably bound to (a signed-in
  // account), never from the contact email a guest typed. The email still finds the customer's used discounts: that can only take a
  // once-per-customer discount away, never grant one.
  let customer: PricingInputs["customer"] = {};
  let verifiedId: string | undefined;
  let verifiedCustomer: VerifiedCustomer | null = null;
  let taxExemptCustomerId: string | null = null;
  if (cart.verifiedCustomerId) {
    const needsOrderCount = functions.some(fn => (fn.cartTransform?.canReadCustomers || fn.paymentCustomization?.canReadCustomers || fn.deliveryCustomization?.canReadCustomers || fn.validation?.canReadCustomers) && fn.inputQuery.includes("numberOfOrders"));
    const [row] = await db.select({
      id: customers.id,
      legacyId: customers.legacyId,
      email: customers.email,
      firstName: customers.firstName,
      lastName: customers.lastName,
      phone: customers.phone,
      acceptsMarketing: customers.acceptsMarketing,
      tags: customers.tags,
      numberOfOrders: needsOrderCount
        ? sql<number>`(select count(*)::int from ${orders} where ${orders.orgId} = ${orgId} and ${orders.customerId} = ${cart.verifiedCustomerId})`
        : sql<null>`null`,
      taxExempt: customers.taxExempt,
      createdAt: customers.createdAt,
      updatedAt: customers.updatedAt,
    }).from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, cart.verifiedCustomerId), isNull(customers.redactedAt)));
    if (row) {
      let sessionValid = true;
      if (cart.verifiedSessionId) {
        // Refresh rotates the access token within a session. Logout revokes every token in it.
        const [activeToken] = await db.select({ id: customerTokens.id }).from(customerTokens).where(and(
          eq(customerTokens.orgId, orgId),
          eq(customerTokens.sessionId, cart.verifiedSessionId),
          eq(customerTokens.customerId, row.id),
          isNull(customerTokens.revokedAt),
          gt(customerTokens.refreshExpiresAt, sessionNow),
        )).limit(1);
        sessionValid = Boolean(activeToken);
      }
      if (sessionValid) {
        verifiedId = row.id;
        verifiedCustomer = {
          id: row.id,
          legacyId: row.legacyId,
          email: row.email,
          firstName: row.firstName,
          lastName: row.lastName,
          phone: row.phone,
          acceptsMarketing: row.acceptsMarketing,
          tags: row.tags,
          ...(row.numberOfOrders == null ? {} : { numberOfOrders: row.numberOfOrders }),
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };
        if (row.taxExempt && cart.verifiedSessionId && shop.taxMode === "stripe_tax") {
          taxExemptCustomerId = row.id;
        }
      }
    }
  }
  const usedBy = verifiedId ?? known;
  if (usedBy) {
    // The discounts this customer used: on an order that was not cancelled, or committed on one of her subscription contracts. What "once per
    // customer" counts, in one statement, so a checkout costs no more statements than before contracts took codes.
    const used = await usedDiscounts(db, orgId, usedBy);
    customer = { ...(verifiedId ? { id: verifiedId } : {}), usedDiscountIds: used.map((u) => u.id) };
  }

  // A card that was switched off, has expired, is spent or is in another currency stays on the cart's list but pays nothing and is not shown.
  const appliedKeys = cart.giftCardKeys ?? [];
  const cardRows = await cardsByApplicationKeys(db, orgId, appliedKeys);
  const cardByKey = new Map(cardRows.map(card => [card.applicationKey, card]));
  const payingCards = appliedKeys.flatMap(applicationKey => {
    const card = cardByKey.get(applicationKey);
    return card && spendable(card, now) && (!cart.currency || card.currency === cart.currency)
      ? [{ id: card.id, applicationKey, legacyId: card.legacyId, lastCharacters: card.lastCharacters, balanceMinor: card.balanceMinor }] : [];
  });

  // A market that was disabled since the cart was made sells nothing (the cart paths move such a cart; this keeps a caller that did not from pricing in it).
  const found = cart.marketId ? await readMarket(db, orgId, cart.marketId, reads.markets) : null;
  const market = found?.enabled ? found : null;

  return {
    giftCards: payingCards,
    revokedGiftCardKeys: new Set(appliedKeys.filter(key => !cardByKey.has(key))),
    automatic: automatic.map(discountToEngine),
    functions,
    customer,
    verifiedCustomer,
    shipping: {
      zones: zones.map((z) => ({
        id: z.id, name: z.name, position: z.position, countries: z.countries, regions: z.regions,
        rates: rates.filter((r) => r.zoneId === z.id).map(engineRate),
        // A zone of a custom profile (db/0831; src/fulfillment/multi-profile.ts). A zone pointing at the general profile's row is the general profile's.
        ...(z.profileId && z.profileId !== general ? { profileId: z.profileId } : {}),
      })),
      ...(profiled.length ? { productProfiles: Object.fromEntries(profiled) } : {}),
      // Local delivery zones that cover the address are offered beside pickup (src/fulfillment/local-delivery.ts).
      pickup: [...rates.filter((r) => r.zoneId === null).map(engineRate), ...await localDeliveryRates(db, orgId, cart.deliveryAddress)],
      fallbackFlatMinor: shop.flat,
    },
    destination: cart.deliveryAddress
      ? { country: cart.deliveryAddress.countryCode.toUpperCase(), region: cart.deliveryAddress.provinceCode ?? null }
      : { country: (cart.buyerCountry ?? shop.country).toUpperCase() },
    taxMode: taxExemptCustomerId ? "none" : shop.taxMode,
    taxExemptCustomerId,
    shopCountry: shop.country,
    shopCurrency: shop.currency.trim(),
    presentment: await loadPresentment(db, orgId, market, shop.currency.trim(), variantIds, undefined, reads.rates),
    taxInclusive: market ? market.taxInclusive : shop.pricesIncludeTax,
    shopTimeZone: shop.timeZone ?? "UTC",
    shopDomain: shop.shopDomain,
  };
}
