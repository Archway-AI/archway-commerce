// Renderers of the accounts family (src/events/shopify/render.ts): customers, the shop, apps and the compliance topics, written as Shopify's REST resource JSON.
// Each reads the resource the outbox row names by the numeric id the row carries (never the row's own personal fields: a customers/* row may have been
// stubbed to `{ id, redacted }` by an erasure), in the shape of the topic's sample payload (src/events/shopify/samples.ts): the same keys
// at every level, numeric ids as numbers, timestamps as ISO strings. A key Archway has no data for is null, [] or the neutral default, with the reason.
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { derivedLegacyId, parseAdminGid } from "../../admin-graphql/gids.ts";
import { consentAt } from "../../customer/consent.ts";
import type { Db } from "../../db/client.ts";
import {
  customerAddresses, customers, discountCodes, giftCards, locations, orders, products, returnLines, returns, sellingPlanGroupProducts, sellingPlanGroups, sellingPlanGroupVariants,
  customerPaymentMethods, sellingPlans, shops, subscriptionBillingAttempts, subscriptionContracts, variants,
} from "../../db/schema.ts";
import { attemptErrorCode } from "../../subscriptions/billing-errors.ts";
import { claimOfAttempt } from "../../subscriptions/cycle-charges.ts";
import { decimal, gid } from "../../format.ts";
import { returnName } from "../../returns/store.ts";
import { loadShopSettings } from "../../shop/settings.ts";
import { shopIdOf } from "../../shop/domain.ts";
import type { ReverseDeliveryPayload } from "../reverse-delivery.ts";
import type { ReverseDispositionPayload } from "../reverse-disposition.ts";
import type { ReturnUpdatePayload } from "../return-update.ts";
import { orderMoneySet } from "./orders.ts";
import { ResourceGone, registerRenderers, withMetafields } from "./render.ts";
import type { RenderContext, Renderer } from "./render.ts";

type Payload = Record<string, unknown>;
type Customer = typeof customers.$inferSelect;
type Address = typeof customerAddresses.$inferSelect;

let regionNames: Intl.DisplayNames | undefined;
const getRegionNames = () => (regionNames ??= new Intl.DisplayNames(["en"], { type: "region" }));
/** `CA` -> `Canada`; a code the runtime does not know stays as it is. */
const countryName = (code: string | null): string | null => {
  if (!code) return null;
  try { return getRegionNames().of(code.trim()) ?? code.trim(); } catch { return code.trim(); }
};

/** The numeric id an outbox payload carries (a number, a digit string, or a gid). */
function numericId(value: unknown, what: string): bigint {
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string") {
    if (/^\d{1,19}$/.test(value)) return BigInt(value);
    const parsed = parseAdminGid(value);
    if (parsed && /^\d+$/.test(parsed.id)) return BigInt(parsed.id);
  }
  throw new Error(`${what}: the outbox row carries no usable id`);
}

/** A UUID-keyed row's id as a JSON number: the same digits GraphQL shows as legacyResourceId (derivedLegacyId is 53 bits, so exact). */
const exactDerivedId = (uuid: string): number => Number(derivedLegacyId(uuid));

// ---- customers ------------------------------------------------------------------------------------

/** Shopify's customer address (`default_address` and each of `addresses`). */
function addressResource(a: Address, customerLegacyId: bigint) {
  const country = a.countryCode.trim();
  return {
    id: Number(a.legacyId), customer_id: Number(customerLegacyId), first_name: a.firstName, last_name: a.lastName, company: a.company,
    address1: a.address1, address2: a.address2, city: a.city,
    // Archway keeps the zone's code only; Shopify's `province` is its name. The code is what the Customer Account API already shows as `province`.
    province: a.zoneCode, country: countryName(country), zip: a.zip, phone: a.phone,
    name: [a.firstName, a.lastName].filter((part) => part && part.trim()).join(" "), province_code: a.zoneCode, country_code: country, country_name: countryName(country),
    default: a.isDefault,
  };
}

/** The shop's currency, which is every customer's (Archway sells in one currency per shop). */
async function shopCurrency(db: Db, orgId: string): Promise<string> {
  const [shop] = await db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  return shop?.currency.trim() ?? "USD";
}

async function readCustomer(db: Db, orgId: string, legacyId: bigint): Promise<Customer> {
  const [customer] = await db.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.legacyId, legacyId)));
  if (!customer) throw new Error(`customer ${legacyId} not found`);
  return customer;
}

async function emailDecision(ctx: RenderContext, c: Customer) {
  if (c.redactedAt || !c.marketingConsentAt) {
    return { state: c.redactedAt ? "redacted" : "not_subscribed", opt_in_level: null, consent_updated_at: null };
  }
  const current = await consentAt(ctx.db, ctx.orgId, c.id, "email", c.marketingConsentAt);
  const state = c.acceptsMarketing ? "subscribed" : current?.state === "pending" ? "pending" : "unsubscribed";
  return { state, opt_in_level: current?.optInLevel?.toLowerCase() ?? null, consent_updated_at: c.marketingConsentAt.toISOString() };
}

function smsDecision(c: Customer) {
  return {
    state: c.redactedAt ? "redacted" : c.smsMarketingState,
    opt_in_level: c.redactedAt ? null : c.smsOptInLevel?.toLowerCase() ?? null,
    consent_updated_at: c.redactedAt ? null : c.smsConsentAt?.toISOString() ?? null,
    consent_collected_from: "other",
  };
}

/** The customer in the shape of Shopify's `customers/*` REST payload. */
async function customerResource(ctx: RenderContext, payload: Payload) {
  const c = await readCustomer(ctx.db, ctx.orgId, numericId(payload.id, "customer"));
  const addresses = c.redactedAt ? [] : await ctx.db.select().from(customerAddresses)
    .where(and(eq(customerAddresses.orgId, ctx.orgId), eq(customerAddresses.customerId, c.id))).orderBy(asc(customerAddresses.createdAt), asc(customerAddresses.legacyId));
  const rendered = addresses.map((a) => addressResource(a, c.legacyId));
  const resource = {
    id: Number(c.legacyId), created_at: c.createdAt.toISOString(), updated_at: c.updatedAt.toISOString(), first_name: c.firstName, last_name: c.lastName,
    // Shopify: enabled once the person has an account. Archway: once the address was proven by a sign-in (customers/enable).
    state: c.emailVerifiedAt ? "enabled" : "disabled",
    note: c.note, verified_email: c.emailVerifiedAt !== null,
    // Archway has no multipass sign-in.
    multipass_identifier: null,
    tax_exempt: c.taxExempt, email: c.redactedAt ? null : c.email, phone: c.redactedAt ? null : c.phone, currency: await shopCurrency(ctx.db, ctx.orgId),
    addresses: rendered,
    // Archway records a tax-exempt flag, not Shopify's per-region exemption codes.
    tax_exemptions: [],
    admin_graphql_api_id: gid("Customer", c.legacyId),
    default_address: rendered.find((a) => a.default) ?? null,
    // Not in the sample, but Shopify's customer payloads carry them and handlers read them.
    tags: c.tags.join(", "),
    email_marketing_consent: await emailDecision(ctx, c),
    sms_marketing_consent: c.smsConsentAt ? smsDecision(c) : null,
  };
  if (c.redactedAt) return resource;
  return withMetafields(ctx, resource, { type: "CUSTOMER", resource: "customer", uuid: c.id, legacyId: Number(c.legacyId) });
}

async function emailConsent(ctx: RenderContext, payload: Payload) {
  // Before the topics split, queued SMS events also used this key.
  if ((payload.marketing_consent as Payload | undefined)?.channel === "sms") {
    throw new ResourceGone("An SMS change cannot be delivered to an email consent subscription.");
  }
  const c = await readCustomer(ctx.db, ctx.orgId, numericId(payload.id, "customer"));
  return {
    customer_id: Number(c.legacyId), email_address: c.redactedAt ? null : c.email,
    email_marketing_consent: await emailDecision(ctx, c),
  };
}

async function smsConsent(ctx: RenderContext, payload: Payload) {
  const c = await readCustomer(ctx.db, ctx.orgId, numericId(payload.id, "customer"));
  return { id: Number(c.legacyId), phone: c.redactedAt ? null : c.phone, sms_marketing_consent: smsDecision(c) };
}

// ---- the shop -------------------------------------------------------------------------------------

/** `(GMT-05:00) America/New_York`: Shopify prints its own label for the zone; Archway has the zone's name and computes its offset at the time of the event. */
function timezoneLabel(iana: string | null, at: Date): string {
  const zone = iana ?? "UTC";
  try {
    const offset = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? "GMT";
    return `(${offset === "GMT" ? "GMT+00:00" : offset}) ${zone}`;
  } catch { return `(GMT+00:00) ${zone}`; }
}

/** The shop as Shopify's REST `shop` resource (the body of shop/update and app/uninstalled, and the source of the shop's id for the rest). */
async function shopResource(ctx: RenderContext) {
  const { db, orgId } = ctx;
  const [shop] = await db.select().from(shops).where(eq(shops.orgId, orgId));
  if (!shop) throw new Error(`shop ${orgId} not found`);
  const [{ active, primary }] = (await db.execute<{ active: number; primary: string | null }>(sql`
    select count(*)::int as active, (array_agg(id order by is_default desc, name))[1]::text as primary
    from ${locations} where org_id = ${orgId} and active`)).rows;
  const [{ discounted }] = (await db.execute<{ discounted: boolean }>(sql`select exists (select 1 from ${discountCodes} where org_id = ${orgId}) as discounted`)).rows;
  const [{ cards }] = (await db.execute<{ cards: boolean }>(sql`select exists (select 1 from ${giftCards} where org_id = ${orgId}) as cards`)).rows;
  const urls = (await loadShopSettings(db, orgId).catch(() => undefined))?.urls ?? {};
  const storefrontHost = (() => { try { return new URL(urls.storefrontOrigin ?? urls.storefrontUrl ?? "").host; } catch { return ctx.shopDomain; } })();
  const address = (shop.address ?? {}) as Record<string, string | undefined>;
  const countryCode = (address.countryCode ?? shop.country).trim();
  const currency = shop.currency.trim();
  const format = shop.moneyFormat;
  const shopId = shopIdOf(orgId);
  const resource = {
    id: shopId, name: shop.name, email: shop.email ?? shop.contactEmail, domain: storefrontHost,
    province: address.provinceCode ?? null, country: countryCode, address1: address.address1 ?? null, zip: address.zip ?? null, city: address.city ?? null,
    // Where the shop was made (Shopify: the channel that created it). Archway has no such record.
    source: null,
    phone: address.phone ?? null,
    // Archway stores no coordinates for a shop.
    latitude: null, longitude: null,
    // One storefront language per shop.
    primary_locale: "en",
    address2: address.address2 ?? null, created_at: shop.createdAt.toISOString(),
    // The shop row has no change time; the event's own time is when it last changed.
    updated_at: ctx.at.toISOString(),
    country_code: countryCode, country_name: countryName(countryCode), currency, customer_email: shop.contactEmail ?? shop.email,
    timezone: timezoneLabel(shop.ianaTimezone, ctx.at), iana_timezone: shop.ianaTimezone,
    // Archway keeps no name for the owner of a shop.
    shop_owner: null,
    money_format: format, money_with_currency_format: `${format} ${currency}`, weight_unit: countryCode === "US" ? "lb" : "kg",
    province_code: address.provinceCode ?? null,
    // Archway has no shop-wide tax-inclusive setting to report: prices and tax come from the pricing engine and Stripe Tax.
    taxes_included: null, auto_configure_tax_inclusivity: null, tax_shipping: null, county_taxes: null,
    // Archway has no Shopify plan.
    plan_display_name: null, plan_name: null,
    has_discounts: discounted, has_gift_cards: cards,
    myshopify_domain: ctx.shopDomain,
    google_apps_domain: null, google_apps_login_enabled: null,
    money_in_emails_format: format, money_with_currency_in_emails_format: `${format} ${currency}`,
    // Shopify Payments does not exist here; the shop takes payments through its Stripe account.
    eligible_for_payments: shop.stripeAccountId !== null, requires_extra_payments_agreement: false,
    // There is no storefront password.
    password_enabled: false,
    has_storefront: true, finances: true,
    primary_location_id: primary ? exactDerivedId(primary) : null,
    checkout_api_supported: true, multi_location_enabled: active > 1, setup_required: false, pre_launch_enabled: false,
    enabled_presentment_currencies: [currency],
    // Archway's checkout has no marketing opt-in boxes.
    marketing_sms_consent_enabled_at_checkout: false, marketing_email_consent_enabled_at_checkout: false, transactional_sms_disabled: false,
  };
  return withMetafields(ctx, resource, { type: "SHOP", resource: "shop", uuid: orgId, legacyId: shopId });
}

/** app/scopes_update: the app installation, with the shop it is on as a gid (as Shopify sends it). */
async function scopesUpdate(ctx: RenderContext, payload: Payload) {
  const legacy = numericId(payload.id, "app installation");
  return {
    id: Number(legacy), admin_graphql_api_id: gid("AppInstallation", legacy), shop_id: gid("Shop", shopIdOf(ctx.orgId)),
    previous: payload.previous as string[], current: payload.current as string[], updated_at: payload.updated_at as string,
  };
}

// ---- compliance -----------------------------------------------------------------------------------

/** The person a compliance request is about. After an erasure the row holds no address or phone, and none is sent. */
async function complianceCustomer(ctx: RenderContext, payload: Payload) {
  const ref = payload.customer as { id?: unknown } | undefined;
  const c = await readCustomer(ctx.db, ctx.orgId, numericId(ref?.id, "customer"));
  return { id: Number(c.legacyId), admin_graphql_api_id: gid("Customer", c.legacyId), email: c.redactedAt ? null : c.email, phone: c.redactedAt ? null : c.phone };
}

const orderIds = (value: unknown): number[] => (Array.isArray(value) ? value.map((v) => Number(v)) : []);

const dataRequest: Renderer = async (ctx, payload) => ({
  shop_id: shopIdOf(ctx.orgId), shop_domain: ctx.shopDomain, customer: await complianceCustomer(ctx, payload), orders_requested: orderIds(payload.orders_requested),
  // Shopify's request id is a number; Archway's is a UUID, so the number is derived from it (stable, 48 bits).
  data_request: { id: exactDerivedId(String((payload.data_request as { id?: unknown } | undefined)?.id ?? "")) },
});

const redact: Renderer = async (ctx, payload) => ({
  shop_id: shopIdOf(ctx.orgId), shop_domain: ctx.shopDomain, customer: await complianceCustomer(ctx, payload), orders_to_redact: orderIds(payload.orders_to_redact),
});

const shopRedact: Renderer = async (ctx) => ({ shop_id: shopIdOf(ctx.orgId), shop_domain: ctx.shopDomain });

// ---- discounts ------------------------------------------------------------------------------------

type Discount = typeof discountCodes.$inferSelect;
/** Shopify's discount node: a code discount or an automatic one. Archway's discount ids are UUIDs, so the number in the gid is derived from the UUID. */
const discountGid = (method: unknown, uuid: string) => gid(method === "automatic" ? "DiscountAutomaticNode" : "DiscountCodeNode", exactDerivedId(uuid));

/** Shopify's DiscountStatus when the body is made (the first try, seconds after the event): not started yet, running, or over (an inactive discount counts as over). */
const discountStatus = (d: Discount, at: Date): "ACTIVE" | "EXPIRED" | "SCHEDULED" =>
  !d.active || (d.endsAt !== null && d.endsAt <= at) ? "EXPIRED" : d.startsAt > at ? "SCHEDULED" : "ACTIVE";

const readDiscount = async (ctx: RenderContext, payload: Payload) => {
  const [d] = await ctx.db.select().from(discountCodes).where(and(eq(discountCodes.orgId, ctx.orgId), eq(discountCodes.id, String(payload.id))));
  if (!d) throw new Error(`discount ${String(payload.id)} not found`);
  return d;
};

const discountWritten = (created: boolean): Renderer => async (ctx, payload) => {
  const d = await readDiscount(ctx, payload);
  return {
    admin_graphql_api_id: discountGid(d.method, d.id), title: d.title ?? d.code ?? "", status: discountStatus(d, new Date()),
    // The table keeps no creation or change time: an event of creation is the creation time, and an update's time is its own.
    created_at: created ? ctx.at.toISOString() : null, updated_at: ctx.at.toISOString(),
  };
};

/** The row is gone by the time a delete is rendered: the outbox payload names the discount, the event's time is when it was deleted. */
const discountDeleted: Renderer = async (ctx, payload) => ({ admin_graphql_api_id: discountGid(payload.method, String(payload.id)), deleted_at: ctx.at.toISOString() });

/** discounts/redeemcode_added and _removed: one code each, as Shopify's 2026-10 sample, with the discount's id as discounts/create gives it. */
const redeemCodeChanged: Renderer = async (ctx, payload) => {
  const code = payload.redeemCode as { id: string; code: string };
  return {
    admin_graphql_api_id: discountGid("code", String(payload.id)),
    redeem_code: { id: gid("DiscountRedeemCode", exactDerivedId(code.id)), code: code.code },
    updated_at: ctx.at.toISOString(),
  };
};

// ---- returns --------------------------------------------------------------------------------------

const readReturn = async (ctx: RenderContext, payload: Payload) => {
  const [ret] = await ctx.db.select().from(returns).where(and(eq(returns.orgId, ctx.orgId), eq(returns.legacyId, numericId(payload.id, "return"))));
  if (!ret) throw new Error(`return ${String(payload.id)} not found`);
  const [order] = await ctx.db.select().from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, ret.orderId)));
  return { ret, order };
};

// A later transition can commit before delivery. The topic fixes the status at the time of the event.
const returnHead = (ret: typeof returns.$inferSelect, order: typeof orders.$inferSelect, status: "requested" | "open" | "declined") => ({
  id: Number(ret.legacyId), admin_graphql_api_id: gid("Return", ret.legacyId), status,
  order: { id: Number(order.legacyId), admin_graphql_api_id: gid("Order", order.legacyId) },
});

/** returns/request and returns/approve: the return with its lines, in Shopify's REST shape. */
const returnWhole = (status: "requested" | "open"): Renderer => async (ctx, payload) => {
  const { ret, order } = await readReturn(ctx, payload);
  // Notes come from the live rows so erasure still takes effect. Quantities and fees are fixed at the event.
  const rows = await ctx.db.select().from(returnLines).where(and(eq(returnLines.orgId, ctx.orgId), eq(returnLines.returnId, ret.id))).orderBy(asc(returnLines.id));
  const snapshot = payload.return_line_items as { id: string; quantity: number }[] | undefined;
  const quantities = new Map(snapshot?.map(line => [line.id, line.quantity]));
  const lines = rows.map(line => ({ ...line, quantity: snapshot ? quantities.get(line.id) ?? 0 : line.quantity })).filter(line => line.quantity > 0);
  const fee = typeof payload.return_shipping_fee_minor === "string" ? BigInt(payload.return_shipping_fee_minor) : ret.returnShippingFeeMinor;
  return {
    ...returnHead(ret, order, status),
    total_return_line_items: lines.reduce((sum, l) => sum + l.quantity, 0),
    name: returnName(order, ret),
    return_line_items: lines.map((l) => ({
      id: exactDerivedId(l.id), admin_graphql_api_id: gid("ReturnLineItem", l.id), quantity: l.quantity, return_reason: l.reason, customer_note: l.customerNote,
      line_item: { id: exactDerivedId(l.orderLineId), admin_graphql_api_id: gid("LineItem", exactDerivedId(l.orderLineId)) },
    })),
    return_shipping_fees: fee > 0n ? [{
      id: exactDerivedId(ret.id), admin_graphql_api_id: gid("ReturnShippingFee", ret.id), price: orderMoneySet(order)(fee),
    }] : [],
    exchange_line_items: [], total_exchange_line_items: 0,
    requested_at: ret.requestedAt.toISOString(),
  };
};

const returnUpdated: Renderer = async (_ctx, payload) => {
  const change = payload as ReturnUpdatePayload;
  const reference = (item: { admin_graphql_api_id: string }) => ({ admin_graphql_api_id: item.admin_graphql_api_id });
  const fees = (items: ReturnUpdatePayload["restocking_fees"]) => ({
    updates: items.updates.map(reference), removals: items.removals.map(reference),
  });
  return {
    admin_graphql_api_id: change.admin_graphql_api_id,
    return_line_items: { removals: change.return_line_items.removals.map(item => ({ ...reference(item), delta: item.delta })) },
    restocking_fees: fees(change.restocking_fees),
    return_shipping_fees: fees(change.return_shipping_fees),
  };
};

const returnDeclined: Renderer = async (ctx, payload) => {
  const { ret, order } = await readReturn(ctx, payload);
  return { ...returnHead(ret, order, "declined"), decline: { reason: ret.declineReason, note: ret.declineNote } };
};

const reverseDelivery: Renderer = async (_ctx, payload) => {
  if (payload.redacted || !payload.shipping_deliverable) throw new ResourceGone("Return shipment details were removed.");
  const { id, admin_graphql_api_id, return: ret, shipping_deliverable } = payload as ReverseDeliveryPayload;
  return {
    id, admin_graphql_api_id, return: ret,
    shipping_deliverable: {
      tracking: shipping_deliverable.tracking ?? { carrier_name: null, tracking_number: null, tracking_url: null },
      label: shipping_deliverable.label ?? { public_file_url: null, created_at: null },
    },
  };
};

const reverseDisposition: Renderer = async (_ctx, payload) => {
  const { id, admin_graphql_api_id, dispositions } = payload as ReverseDispositionPayload;
  const ref = (type: string, uuid: string) => ({ id: exactDerivedId(uuid), admin_graphql_api_id: gid(type, uuid) });
  return {
    id, admin_graphql_api_id,
    dispositions: dispositions.map(d => ({
      reverse_fulfillment_order_line_item: ref("ReverseFulfillmentOrderLineItem", d.reverse_fulfillment_order_line_item_id),
      reverse_delivery_line_item: d.reverse_delivery_line_item_id ? ref("ReverseDeliveryLineItem", d.reverse_delivery_line_item_id) : null,
      type: d.type,
      location: d.location_id ? ref("Location", d.location_id) : null,
      quantity: d.quantity,
    })),
    total_dispositions: dispositions.length,
  };
};

const returnTransition = (status: "canceled" | "closed" | "open"): Renderer => async (_ctx, payload) => ({
  id: payload.id,
  admin_graphql_api_id: payload.admin_graphql_api_id,
  order_id: payload.order_id,
  status,
});

// ---- selling plan groups --------------------------------------------------------------------------

const sellingPlanGroup: Renderer = async (ctx, payload) => {
  const g = sellingPlanGroups;
  const [group] = await ctx.db.select().from(g).where(and(eq(g.orgId, ctx.orgId), eq(g.legacyId, numericId(payload.id, "selling plan group"))));
  if (!group) throw new Error(`selling plan group ${String(payload.id)} not found`);
  const plans = await ctx.db.select().from(sellingPlans).where(and(eq(sellingPlans.orgId, ctx.orgId), eq(sellingPlans.groupId, group.id))).orderBy(asc(sellingPlans.position), asc(sellingPlans.legacyId));
  const productIds = (await ctx.db.select({ id: sellingPlanGroupProducts.productId }).from(sellingPlanGroupProducts).where(and(eq(sellingPlanGroupProducts.orgId, ctx.orgId), eq(sellingPlanGroupProducts.groupId, group.id)))).map((r) => r.id);
  const variantIds = (await ctx.db.select({ id: sellingPlanGroupVariants.variantId }).from(sellingPlanGroupVariants).where(and(eq(sellingPlanGroupVariants.orgId, ctx.orgId), eq(sellingPlanGroupVariants.groupId, group.id)))).map((r) => r.id);
  const offered = productIds.length ? await ctx.db.select().from(products).where(and(eq(products.orgId, ctx.orgId), inArray(products.id, productIds))).orderBy(asc(products.legacyId)) : [];
  const offeredVariants = variantIds.length ? await ctx.db.select().from(variants).where(and(eq(variants.orgId, ctx.orgId), inArray(variants.id, variantIds))).orderBy(asc(variants.legacyId)) : [];
  const currency = await shopCurrency(ctx.db, ctx.orgId);
  const discounted = plans.some((p) => p.adjustmentType !== "none");
  return {
    admin_graphql_api_id: gid("SellingPlanGroup", group.legacyId), id: Number(group.legacyId), name: group.name,
    // Archway has no merchant code, and the app that made the group is a free-text name here, not an app gid.
    merchant_code: null, admin_graphql_api_app: null, app_id: null,
    description: null, options: group.optionNames, position: null,
    summary: `${plans.length} delivery frequenc${plans.length === 1 ? "y" : "ies"}${discounted ? ", discount" : ""}`,
    selling_plans: plans.map((p, index) => ({
      name: p.name, options: p.optionValues, position: index + 1, description: p.description,
      billing_policy: { interval: p.billingInterval?.toLowerCase() ?? null, interval_count: p.billingIntervalCount, min_cycles: null, max_cycles: null },
      // Archway has no delivery anchors or cutoffs: a delivery is made as soon as it is due.
      delivery_policy: { interval: p.deliveryInterval?.toLowerCase() ?? null, interval_count: p.deliveryIntervalCount, anchors: [], cutoff: null, pre_anchor_behavior: "asap" },
      pricing_policies: p.adjustmentType === "none" ? [] : [{
        policy_type: "fixed", adjustment_type: p.adjustmentType, adjustment_value: p.adjustmentType === "percentage" ? Number(p.adjustmentValue) : decimal(p.adjustmentValue, currency),
      }],
    })),
    product_variants: offeredVariants.map((v) => ({ id: Number(v.legacyId), admin_graphql_api_id: gid("ProductVariant", v.legacyId), title: v.title, product_id: offered.find((p) => p.id === v.productId) ? Number(offered.find((p) => p.id === v.productId)!.legacyId) : null })),
    products: offered.map((p) => ({ id: Number(p.legacyId), admin_graphql_api_id: gid("Product", p.legacyId), title: p.title, handle: p.handle })),
  };
};

const sellingPlanGroupDeleted: Renderer = async (_ctx, payload) => {
  const legacy = numericId(payload.id, "selling plan group");
  return { admin_graphql_api_id: gid("SellingPlanGroup", legacy), id: Number(legacy) };
};

// ---- subscription contracts -----------------------------------------------------------------------

const subscriptionContract: Renderer = async (ctx, payload) => {
  const c = subscriptionContracts;
  const [contract] = await ctx.db.select().from(c).where(and(eq(c.orgId, ctx.orgId), eq(c.legacyId, numericId(payload.id, "subscription contract"))));
  if (!contract) throw new Error(`subscription contract ${String(payload.id)} not found`);
  const [customer] = await ctx.db.select({ legacyId: customers.legacyId }).from(customers).where(and(eq(customers.orgId, ctx.orgId), eq(customers.id, contract.customerId)));
  // A contract made through the Admin API has no origin order.
  const [origin] = contract.originOrderId
    ? await ctx.db.select({ legacyId: orders.legacyId }).from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, contract.originOrderId))) : [];
  return {
    admin_graphql_api_id: gid("SubscriptionContract", contract.legacyId), id: Number(contract.legacyId),
    // No fixed minimum or maximum number of billing cycles.
    billing_policy: { interval: contract.billingInterval.toLowerCase(), interval_count: contract.billingIntervalCount, min_cycles: null, max_cycles: null },
    currency_code: contract.currency.trim(),
    customer_id: customer ? Number(customer.legacyId) : null, admin_graphql_api_customer_id: customer ? gid("Customer", customer.legacyId) : null,
    delivery_policy: { interval: contract.deliveryInterval.toLowerCase(), interval_count: contract.deliveryIntervalCount },
    status: contract.status,
    admin_graphql_api_origin_order_id: origin ? gid("Order", origin.legacyId) : null, origin_order_id: origin ? Number(origin.legacyId) : null,
    // The contract's version counts every change to it, as Shopify's revision does.
    revision_id: String(contract.version),
  };
};

// A later unskip can change the same cycle before delivery. Keep the committed event's values.
const subscriptionBillingCycle: Renderer = async (_ctx, payload) => ({
  subscription_contract_id: payload.subscription_contract_id, cycle_start_at: payload.cycle_start_at,
  cycle_end_at: payload.cycle_end_at, cycle_index: payload.cycle_index, contract_edit: null,
  billing_attempt_expected_date: payload.billing_attempt_expected_date, skipped: payload.skipped, edited: payload.edited,
});

// ---- subscription billing attempts --------------------------------------------------------------------

/**
 * subscription_billing_attempts/success, /failure and /challenged: Shopify's REST SubscriptionBillingAttempt. The keys are the
 * REST resource's. The outbox row names the attempt by its uuid. The error code is the one the Admin GraphQL API shows, lower
 * case as Shopify's REST payloads write enum values; the message names Stripe's code and decline code when they are known.
 */
const subscriptionBillingAttempt: Renderer = async (ctx, payload) => {
  const a = subscriptionBillingAttempts;
  const [attempt] = await ctx.db.select().from(a).where(and(eq(a.orgId, ctx.orgId), eq(a.id, String(payload.id))));
  if (!attempt) throw new Error(`subscription billing attempt ${String(payload.id)} not found`);
  const [contract] = await ctx.db.select({ legacyId: subscriptionContracts.legacyId }).from(subscriptionContracts)
    .where(and(eq(subscriptionContracts.orgId, ctx.orgId), eq(subscriptionContracts.id, attempt.contractId)));
  const [order] = attempt.orderId ? await ctx.db.select({ legacyId: orders.legacyId }).from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, attempt.orderId))) : [];
  const stripeCodes = [attempt.errorCode && `code: ${attempt.errorCode}`, attempt.declineCode && `decline_code: ${attempt.declineCode}`].filter(Boolean);
  const failed = attempt.status !== "success";
  // The invoice of a cycle claimed with subscriptionBillingAttemptCreate is shown as that claim, with the caller's key, as the Admin API shows it.
  const claim = await claimOfAttempt(ctx.db, attempt);
  return {
    // Archway's attempt has a uuid and no numeric id; admin_graphql_api_id is the id the Admin GraphQL API shows.
    id: null, admin_graphql_api_id: gid("SubscriptionBillingAttempt", claim?.id ?? attempt.id),
    // An attempt made from Stripe's invoice event is keyed by that invoice, as the Admin GraphQL API's idempotencyKey is.
    idempotency_key: claim?.idempotencyKey ?? attempt.stripeInvoiceId,
    order_id: order ? Number(order.legacyId) : null, admin_graphql_api_order_id: order ? gid("Order", order.legacyId) : null,
    subscription_contract_id: contract ? Number(contract.legacyId) : null, admin_graphql_api_subscription_contract_id: contract ? gid("SubscriptionContract", contract.legacyId) : null,
    ready: attempt.status !== "dispatching",
    error_message: failed && attempt.errorMessage ? `${attempt.errorMessage}${stripeCodes.length ? ` (${stripeCodes.join(", ")})` : ""}` : null,
    error_code: attemptErrorCode(attempt)?.toLowerCase() ?? null,
  };
};

// ---- customer payment methods -----------------------------------------------------------------------

/** Shopify's saved card: its gid and token (the card's id), the customer, and the card summary. The name is gone once the customer is erased. */
const customerPaymentMethod: Renderer = async (ctx, payload) => {
  const t = customerPaymentMethods;
  const [card] = await ctx.db.select().from(t).where(and(eq(t.orgId, ctx.orgId), eq(t.id, String(payload.id))));
  if (!card) throw new ResourceGone(`customer payment method ${String(payload.id)} not found`);
  const [customer] = await ctx.db.select({ legacyId: customers.legacyId }).from(customers).where(and(eq(customers.orgId, ctx.orgId), eq(customers.id, card.customerId)));
  return {
    admin_graphql_api_id: gid("CustomerPaymentMethod", card.id), token: card.id,
    customer_id: customer ? Number(customer.legacyId) : null, admin_graphql_api_customer_id: customer ? gid("Customer", customer.legacyId) : null,
    instrument_type: "CustomerCreditCard",
    payment_instrument: { last_digits: card.last4, month: card.expMonth, year: card.expYear, name: card.cardholderName, brand: card.brand },
    resource_type: "Subscriptions",
  };
};

registerRenderers({
  "customer_payment_methods/create": customerPaymentMethod,
  "customer_payment_methods/update": customerPaymentMethod,
  "customer_payment_methods/revoke": customerPaymentMethod,
  "customers/create": customerResource,
  "customers/update": customerResource,
  "customers/enable": customerResource,
  "customers/marketing_consent_update": emailConsent,
  "customers/sms_marketing_consent_update": smsConsent,
  "customers/data_request": dataRequest,
  "customers/redact": redact,
  "shop/update": (ctx) => shopResource(ctx),
  "shop/redact": shopRedact,
  "app/uninstalled": (ctx) => shopResource(ctx),
  "app/scopes_update": scopesUpdate,
  "discounts/create": discountWritten(true),
  "discounts/update": discountWritten(false),
  "discounts/delete": discountDeleted,
  "discounts/redeemcode_added": redeemCodeChanged,
  "discounts/redeemcode_removed": redeemCodeChanged,
  "reverse_deliveries/attach_deliverable": reverseDelivery,
  "reverse_fulfillment_orders/dispose": reverseDisposition,
  "returns/request": returnWhole("requested"),
  "returns/update": returnUpdated,
  "returns/approve": returnWhole("open"),
  "returns/decline": returnDeclined,
  "returns/cancel": returnTransition("canceled"),
  "returns/close": returnTransition("closed"),
  "returns/reopen": returnTransition("open"),
  "selling_plan_groups/create": sellingPlanGroup,
  "selling_plan_groups/update": sellingPlanGroup,
  "selling_plan_groups/delete": sellingPlanGroupDeleted,
  "subscription_contracts/create": subscriptionContract,
  "subscription_contracts/cancel": subscriptionContract,
  "subscription_contracts/update": subscriptionContract,
  "subscription_contracts/pause": subscriptionContract,
  "subscription_contracts/activate": subscriptionContract,
  "subscription_contracts/fail": subscriptionContract,
  "subscription_contracts/expire": subscriptionContract,
  "subscription_billing_cycles/skip": subscriptionBillingCycle,
  "subscription_billing_cycles/unskip": subscriptionBillingCycle,
  "subscription_billing_attempts/success": subscriptionBillingAttempt,
  "subscription_billing_attempts/failure": subscriptionBillingAttempt,
  "subscription_billing_attempts/challenged": subscriptionBillingAttempt,
});
