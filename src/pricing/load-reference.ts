// The pricing input loader as it was at df85c746: src/pricing/load.ts loadPricingInputs and src/functions/apply.ts loadEnabledDiscountFunctions,
// one statement per read. Kept only as the reference that src/pricing/load.differential.test.ts compares the one-statement loader with.
// Not imported by production code.
import { and, asc, eq, gt, isNull, ne, or, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { customerTokens, customers, discountCodes, orderDiscounts, orders, shippingRates, shippingZones, shopFunctions, shops, subscriptionContracts, subscriptionDiscounts } from "../db/schema.ts";
import type { EnabledDiscountFunction } from "../functions/apply.ts";
import { localDeliveryRates } from "../fulfillment/local-delivery.ts";
import { cardsByApplicationKeys, spendable } from "../giftcards/store.ts";
import { loadPresentment, readMarket } from "../markets/store.ts";
import type { EngineRate } from "./engine.ts";
import { discountToEngine } from "./load.ts";
import type { PricingInputs, VerifiedCustomer } from "./load.ts";

const DISCOUNT_TARGET = "cart.lines.discounts.generate.run";

/** Loads enabled discount functions for `orgId` in deterministic creation order. */
async function legacyLoadEnabledDiscountFunctions(
  db: Queryable,
  orgId: string,
): Promise<EnabledDiscountFunction[]> {
  const rows = await db
    .select({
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
    })
    .from(shopFunctions)
    .where(
      and(
        eq(shopFunctions.orgId, orgId),
        eq(shopFunctions.enabled, true),
        eq(shopFunctions.target, DISCOUNT_TARGET),
      ),
    )
    .orderBy(asc(shopFunctions.createdAt), asc(shopFunctions.id));

  return rows.map((row) => ({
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
  }));
}

/** Loads the engine's inputs for a cart. Pass a transaction to read at the same snapshot as the cart. */
export async function legacyLoadPricingInputs(db: Queryable, orgId: string, cart: { buyerEmail: string | null; verifiedCustomerId?: string | null; verifiedSessionId?: string | null; buyerCountry: string | null; deliveryAddress: { countryCode: string; provinceCode?: string | null; zip?: string | null } | null; currency?: string; giftCardKeys?: string[]; marketId?: string | null }, now = new Date(), variantIds: readonly string[] = [], sessionNow = now): Promise<PricingInputs> {
  const [shop] = await db.select({ country: shops.country, currency: shops.currency, flat: shops.flatShippingMinor, taxMode: shops.taxMode, pricesIncludeTax: shops.pricesIncludeTax, timeZone: shops.ianaTimezone }).from(shops).where(eq(shops.orgId, orgId));
  if (!shop) throw new Error(`Shop ${orgId} does not exist`);

  const zones = await db.select().from(shippingZones).where(and(eq(shippingZones.orgId, orgId), eq(shippingZones.active, true)));
  const rates = await db.select().from(shippingRates).where(and(eq(shippingRates.orgId, orgId), eq(shippingRates.active, true)));
  const engineRate = (r: typeof shippingRates.$inferSelect): EngineRate => ({
    id: r.id, name: r.name, kind: r.kind, amountMinor: r.amountMinor, position: r.position,
    minWeightGrams: r.minWeightGrams, maxWeightGrams: r.maxWeightGrams, minSubtotalMinor: r.minSubtotalMinor, maxSubtotalMinor: r.maxSubtotalMinor, freeOverMinor: r.freeOverMinor,
  });

  const automatic = await db.select().from(discountCodes).where(and(
    eq(discountCodes.orgId, orgId), eq(discountCodes.method, "automatic"), eq(discountCodes.active, true),
    or(isNull(discountCodes.endsAt), gt(discountCodes.endsAt, now)),
  ));

  // `customer.id` is what customer-only discounts match, so it is set only for a customer the cart is verifiably bound to (a signed-in
  // account), never from the contact email a guest typed. The email still finds the customer's used discounts: that can only take a
  // once-per-customer discount away, never grant one.
  let customer: PricingInputs["customer"] = {};
  let verifiedId: string | undefined;
  let verifiedCustomer: VerifiedCustomer | null = null;
  let taxExemptCustomerId: string | null = null;
  const known = cart.buyerEmail ? (await db.select({ id: customers.id }).from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, cart.buyerEmail))))[0] : undefined;
  if (cart.verifiedCustomerId) {
    const [row] = await db.select({
      id: customers.id,
      legacyId: customers.legacyId,
      email: customers.email,
      firstName: customers.firstName,
      lastName: customers.lastName,
      phone: customers.phone,
      acceptsMarketing: customers.acceptsMarketing,
      tags: customers.tags,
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
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };
        if (row.taxExempt && cart.verifiedSessionId && shop.taxMode === "stripe_tax") {
          taxExemptCustomerId = row.id;
        }
      }
    }
  }
  const usedBy = verifiedId ?? known?.id;
  if (usedBy) {
    // The discounts this customer used: on an order that was not cancelled, or committed on one of her subscription contracts. What "once per
    // customer" counts, in one statement, so a checkout costs no more statements than before contracts took codes.
    const contractUses = db.selectDistinct({ id: subscriptionDiscounts.discountCodeId }).from(subscriptionDiscounts)
      .innerJoin(subscriptionContracts, and(eq(subscriptionContracts.orgId, subscriptionDiscounts.orgId), eq(subscriptionContracts.id, subscriptionDiscounts.contractId)))
      .where(and(eq(subscriptionDiscounts.orgId, orgId), eq(subscriptionContracts.customerId, usedBy), sql`${subscriptionDiscounts.committedAt} is not null`));
    const used = await db.selectDistinct({ id: orderDiscounts.discountCodeId }).from(orderDiscounts)
      .innerJoin(orders, and(eq(orders.orgId, orderDiscounts.orgId), eq(orders.id, orderDiscounts.orderId)))
      .where(and(eq(orders.orgId, orgId), eq(orderDiscounts.orgId, orgId), eq(orders.customerId, usedBy), ne(orders.status, "cancelled"), sql`${orderDiscounts.discountCodeId} is not null`))
      .union(contractUses);
    customer = { ...(verifiedId ? { id: verifiedId } : {}), usedDiscountIds: used.flatMap((u) => (u.id ? [u.id] : [])) };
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
  const found = cart.marketId ? await readMarket(db, orgId, cart.marketId) : null;
  const market = found?.enabled ? found : null;
  const functions = await legacyLoadEnabledDiscountFunctions(db, orgId);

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
      })),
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
    presentment: await loadPresentment(db, orgId, market, shop.currency.trim(), variantIds),
    taxInclusive: market ? market.taxInclusive : shop.pricesIncludeTax,
    shopTimeZone: shop.timeZone ?? "UTC",
  };
}
