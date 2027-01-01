// Renderers of the orders family (src/events/shopify/render.ts): orders/*, refunds/create, fulfillments/*, draft_orders/* and disputes/* as Shopify's
// REST resources (Order, Refund, Fulfillment, DraftOrder, Dispute, OrderEdit). Each reads the record its outbox row names, by the id the row carries,
// and fills every key of the topic's sample (samples.ts). A key Archway holds no data for is null, [] or Shopify's neutral value, and
// the reason is written beside it.
//
// Ids: a record with a numeric legacy id sends it. A record keyed by a UUID only (order lines, refunds, transactions, locations, order edits, disputes,
// draft lines) sends derivedLegacyId, the number Admin GraphQL gives as its legacyResourceId; `admin_graphql_api_id` is the gid GraphQL gives the
// same record. A derived id can pass 2^53, and a JSON number past it loses its last digits (Number() here, JSON.parse at the receiver).
// Money is Shopify's REST decimal string with two places ("10.00").
import type { LandedCostLineSnapshot } from "../../landed-cost/port.ts";
import { shippingLinesOfOrder } from "../../orders/shipping-lines.ts";
import { publicCartToken, shopperCheckoutId } from "../../cart/public-token.ts";
import { and, asc, eq, inArray } from "drizzle-orm";
import { derivedLegacyId, orderMoney } from "../../admin-graphql/gids.ts";
import type { OrderMoney } from "../../admin-graphql/gids.ts";
import {
  checkouts, customerAddresses, customers, discountCodes, disputes, draftOrders, fulfillmentLines, fulfillments, landedCostQuotes, orderDiscounts, orderEdits, orders, paymentTransactions,
  products, refundLines, refunds, variants,
} from "../../db/schema.ts";
import type { OrderEditChange } from "../../db/schema.ts";
import { fractionDigits, gid } from "../../format.ts";
import { allocateByWeight } from "../../money/allocate.ts";
import { negateMinor, positiveMinor, subtractMinor, sumMinor } from "../../money/money.ts";
import { paymentGatewayNames, termsTemplates } from "../../orders/payment-details.ts";
import { currentOrderMoney, currentTotal, displayCurrentTotal, importedSubtotals, orderSubtotals, refundedTax } from "../../orders/edit.ts";
import { draftGrossAmounts } from "../../money/draft.ts";
import { linePrice, listedWithTax, orderPrices, pricesHoldTax, shownTaxesIncluded, shopifyFulfillment, shopifyTotalMinor, shopifyTransactionAmount, statedBeyondPaid } from "../../orders/imported-refunds.ts";
import { orderLineGroupId } from "../../orders/line-item-group.ts";
import { countryName } from "../../orders/address.ts";
import type { MailingAddress } from "../../orders/address.ts";
import { displayOrderName } from "../../orders/name.ts";
import { marketRefundLedger, refundGroups, refundParts, refundPlansOf, refundTransactions, returnRefundsOf } from "../../orders/shopify-refunds.ts";
import type { RefundGroup } from "../../orders/shopify-refunds.ts";
import { shopFulfillmentMoney, shopOrderLines } from "../../money/shopify.ts";
import type { RefundMoneyPart } from "../../money/shopify.ts";
import { lineStates } from "../../orders/state.ts";
import type { LineState } from "../../orders/state.ts";
import { once, registerRenderers, withMetafields } from "./render.ts";
import type { RenderContext, Renderer } from "./render.ts";

type OrderRow = typeof orders.$inferSelect;
type CustomerRow = typeof customers.$inferSelect;
type AddressRow = typeof customerAddresses.$inferSelect;
type FulfillmentRow = typeof fulfillments.$inferSelect;
type RefundRow = typeof refunds.$inferSelect;
type TransactionRow = typeof paymentTransactions.$inferSelect;
type DraftRow = typeof draftOrders.$inferSelect;
type DisputeRow = typeof disputes.$inferSelect;
type VariantInfo = { legacyId: bigint; weightGrams: number | null; taxable: boolean; inventoryTracked: boolean; hsCode: string | null; countryOfOrigin: string | null };
type ProductInfo = { legacyId: bigint; vendor: string; isGiftCard: boolean };
type Catalog = { variants: Map<string, VariantInfo>; products: Map<string, ProductInfo> };
type LineDuty = { dutyMinor: bigint; importTaxMinor: bigint; customs?: LandedCostLineSnapshot };
type QuoteDutySnapshot = { lines?: LandedCostLineSnapshot[]; lineDuties?: Record<string, { dutyMinor: string; importTaxMinor: string }> };

// ---- formats ----------------------------------------------------------------------------------

/** "10.00": Shopify's REST money string. */
function price(minor: bigint | number | string, currency: string): string {
  const digits = fractionDigits(currency);
  const n = BigInt(minor);
  const abs = n < 0n ? -n : n;
  const scale = 10n ** BigInt(digits);
  const frac = digits === 0 ? "00" : (abs % scale).toString().padStart(digits, "0");
  return `${n < 0n ? "-" : ""}${abs / scale}.${frac}`;
}
type MoneySet = { shop_money: { amount: string; currency_code: string }; presentment_money: { amount: string; currency_code: string } };
type OrderMoneySet = (minor: bigint, shopMinor?: bigint | null) => MoneySet;

const restMoney = ({ amount, currencyCode }: { amount: string; currencyCode: string }) => ({
  amount: amount.padEnd(amount.indexOf(".") + 1 + (fractionDigits(currencyCode) || 2), "0"),
  currency_code: currencyCode,
});

const restMoneySet = ({ shopMoney, presentmentMoney }: ReturnType<OrderMoney>): MoneySet =>
  ({ shop_money: restMoney(shopMoney), presentment_money: restMoney(presentmentMoney) });

export const orderMoneySet = (order: OrderRow): OrderMoneySet => {
  const money = orderMoney(order);
  return (minor, shopMinor) => restMoneySet(money(minor, shopMinor));
};
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const derivedId = (key: string) => Number(derivedLegacyId(key));
const legacyOf = (value: unknown): bigint => {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) throw new Error(`the outbox row names no numeric id (${JSON.stringify(value)})`);
  return BigInt(value);
};
const lower = (currency: string) => currency.trim();

/** An address as Shopify's REST resources carry it. Archway keeps no coordinates (latitude and longitude are null). */
function restAddress(a: MailingAddress | null) {
  if (!a) return null;
  return {
    first_name: a.firstName, address1: a.address1, phone: a.phone, city: a.city, zip: a.zip, province: a.province,
    country: a.country ?? countryName(a.countryCode), last_name: a.lastName, address2: a.address2, company: a.company, latitude: null, longitude: null,
    name: a.name, country_code: a.countryCode, province_code: a.provinceCode,
  };
}

// ---- reads (every one carries org_id) ---------------------------------------------------------

/** What a read that does not depend on the delivery takes from its RenderContext. */
type OrgReads = Pick<RenderContext, "db" | "orgId">;

async function catalogOf(ctx: OrgReads, variantIds: (string | null)[], productIds: (string | null)[]): Promise<Catalog> {
  const vIds = [...new Set(variantIds.filter((x): x is string => !!x))];
  const pIds = [...new Set(productIds.filter((x): x is string => !!x))];
  const [vs, ps] = await Promise.all([
    vIds.length ? ctx.db.select({ id: variants.id, legacyId: variants.legacyId, weightGrams: variants.weightGrams, taxable: variants.taxable, inventoryTracked: variants.inventoryTracked, hsCode: variants.hsCode, countryOfOrigin: variants.countryOfOrigin })
      .from(variants).where(and(eq(variants.orgId, ctx.orgId), inArray(variants.id, vIds))) : [],
    pIds.length ? ctx.db.select({ id: products.id, legacyId: products.legacyId, vendor: products.vendor, isGiftCard: products.isGiftCard })
      .from(products).where(and(eq(products.orgId, ctx.orgId), inArray(products.id, pIds))) : [],
  ]);
  return { variants: new Map(vs.map((v) => [v.id, v])), products: new Map(ps.map((p) => [p.id, p])) };
}

async function customerOf(ctx: OrgReads, match: { id?: string | null; email?: string | null }) {
  const where = match.id ? eq(customers.id, match.id) : match.email ? eq(customers.email, match.email) : null;
  if (!where) return null;
  const [customer] = await ctx.db.select().from(customers).where(and(eq(customers.orgId, ctx.orgId), where));
  if (!customer) return null;
  const [address] = await ctx.db.select().from(customerAddresses)
    .where(and(eq(customerAddresses.orgId, ctx.orgId), eq(customerAddresses.customerId, customer.id), eq(customerAddresses.isDefault, true)));
  return { customer, address: address ?? null };
}

type OrderData = Awaited<ReturnType<typeof readOrderData>>;

/** Everything an order's payloads are built from. Read once per delivery run (`once`): the builders below only read it. */
function orderData(ctx: RenderContext, order: OrderRow) {
  return once(ctx, `order-data:${order.id}`, () => readOrderData(ctx, order));
}

/**
 * Reads only by the org and the order: never by the delivery's topic, time, namespaces or shop domain, which differ between the deliveries that share
 * one read (`orderData`). The parameter's type holds that.
 */
async function readOrderData(ctx: OrgReads, order: OrderRow) {
  const { db, orgId } = ctx;
  // Shopify starts at #1001. Synthetic orders can already use one-based numbers.
  const position = order.number > 1000 ? order.number - 1000 : Math.max(1, order.number);
  const [states, discounts, fRows, fLines, rRows, rLines, txs, edits, owner, plans, quoteRows, shipments] = await Promise.all([
    lineStates(db, orgId, order.id),
    db.select({ row: orderDiscounts, method: discountCodes.method, appliesTo: discountCodes.appliesTo, title: discountCodes.title }).from(orderDiscounts)
      .leftJoin(discountCodes, and(eq(discountCodes.orgId, orderDiscounts.orgId), eq(discountCodes.id, orderDiscounts.discountCodeId)))
      .where(and(eq(orderDiscounts.orgId, orgId), eq(orderDiscounts.orderId, order.id))).orderBy(asc(orderDiscounts.code), asc(orderDiscounts.id)),
    db.select().from(fulfillments).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.orderId, order.id))).orderBy(asc(fulfillments.createdAt), asc(fulfillments.id)),
    db.select().from(fulfillmentLines).where(and(eq(fulfillmentLines.orgId, orgId), eq(fulfillmentLines.orderId, order.id))).orderBy(asc(fulfillmentLines.orderLineId)),
    db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order.id))).orderBy(asc(refunds.createdAt), asc(refunds.id)),
    db.select().from(refundLines).where(and(eq(refundLines.orgId, orgId), eq(refundLines.orderId, order.id))).orderBy(asc(refundLines.orderLineId)),
    db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id))).orderBy(asc(paymentTransactions.createdAt), asc(paymentTransactions.id)),
    db.select({ priceDifferenceMinor: orderEdits.priceDifferenceMinor, taxDifferenceMinor: orderEdits.taxDifferenceMinor }).from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.orderId, order.id))),
    customerOf(ctx, { id: order.customerId }),
    refundPlansOf(ctx, order.id),
    order.landedCostMode === "ddp" && order.landedCostQuoteId && order.checkoutId
      ? db.select({ lineSnapshot: landedCostQuotes.lineSnapshot }).from(landedCostQuotes).where(and(
        eq(landedCostQuotes.orgId, orgId), eq(landedCostQuotes.id, order.landedCostQuoteId), eq(landedCostQuotes.checkoutId, order.checkoutId)))
      : [],
    shippingLinesOfOrder(db, orgId, order.id),
  ]);
  const catalog = await catalogOf(ctx, states.map((s) => s.line.variantId), states.map((s) => s.line.productId));
  const currency = lower(order.currency);
  const groups = refundGroups(rRows, rLines, plans, txs);
  const { allocations: returns } = await returnRefundsOf(ctx, order.id, rRows, plans);
  const lines = states.map((s) => s.line);
  const snapshot = quoteRows[0]?.lineSnapshot as QuoteDutySnapshot | undefined;
  const lineDuties = new Map<string, LineDuty>();
  if (order.landedCostMode === "ddp") {
    const customs = new Map(snapshot?.lines?.map(line => [line.lineId, line]));
    for (const s of states) {
      const quoteLineId = s.line.requiresShipping ? s.line.taxReference ?? s.line.id : null;
      if (!quoteLineId) continue;
      const entry = snapshot?.lineDuties?.[quoteLineId];
      if (!entry) continue;
      const dutyMinor = BigInt(entry.dutyMinor);
      const importTaxMinor = BigInt(entry.importTaxMinor);
      if (dutyMinor > 0n || importTaxMinor > 0n) lineDuties.set(s.line.id, { dutyMinor, importTaxMinor, customs: customs.get(quoteLineId) });
    }
  }
  const shopLinePrices = shopOrderLines(order, lines);
  return {
    order, currency, money: orderMoneySet(order), states, lineDuties, shopLinePrices, shopFulfillments: shopFulfillmentMoney(shopLinePrices, lines, fRows, fLines),
    discounts, fulfillments: fRows, fulfillmentLines: fLines, refunds: rRows, refundLines: rLines, transactions: txs, edits, owner, position, catalog,
    refundGroups: groups, returnRefunds: returns, refundLedger: marketRefundLedger(order, groups, rLines, states, returns, txs), shipments,
  };
}

function orderByLegacyId(ctx: RenderContext, legacyId: bigint): Promise<OrderRow> {
  return once(ctx, `order-legacy:${legacyId}`, async () => {
    const [order] = await ctx.db.select().from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.legacyId, legacyId)));
    if (!order) throw new Error(`order ${legacyId} not found`);
    return order;
  });
}
function orderByUuid(ctx: RenderContext, id: string): Promise<OrderRow> {
  return once(ctx, `order:${id}`, async () => {
    const [order] = await ctx.db.select().from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, id)));
    if (!order) throw new Error(`order ${id} not found`);
    return order;
  });
}

// ---- pieces -----------------------------------------------------------------------------------

/** Archway keeps a tax amount, not its rate or jurisdiction: one line titled "Tax" (or "Import tax" for DDP), rate null. */
const taxLines = (minor: bigint, currency: string, set: MoneySet, title = "Tax") => (minor > 0n
  ? [{ price: price(minor, currency), rate: null, title, price_set: set, channel_liable: false }]
  : []);
const properties = (attributes: { key: string; value: string }[] | null) => (attributes ?? []).map((a) => ({ name: a.key, value: a.value }));
const variantTitleOf = (title: string | null) => (title && title !== "Default Title" ? title : null);
const lineName = (title: string, variantTitle: string | null) => (variantTitleOf(variantTitle) ? `${title} - ${variantTitle}` : title);

function customerResource(c: { customer: CustomerRow; address: AddressRow | null } | null, currency: string) {
  if (!c) return null;
  const { customer: x, address: a } = c;
  const id = Number(x.legacyId);
  return {
    id, created_at: iso(x.createdAt), updated_at: iso(x.updatedAt), first_name: x.firstName, last_name: x.lastName,
    // Archway's customer accounts sign in with an emailed code: a customer who has signed in has an account (enabled); no invitations are kept.
    state: x.emailVerifiedAt ? "enabled" : "disabled", note: x.note, verified_email: x.emailVerifiedAt !== null,
    multipass_identifier: null, // Archway has no Multipass
    tax_exempt: x.taxExempt, email: x.email, phone: x.phone, currency,
    tax_exemptions: [], // Archway's exemption is the yes-or-no above, with no regional exemptions
    admin_graphql_api_id: gid("Customer", x.legacyId),
    default_address: a ? {
      id: Number(a.legacyId), customer_id: id, first_name: a.firstName, last_name: a.lastName, company: a.company, address1: a.address1, address2: a.address2, city: a.city,
      province: null, // Archway keeps the province's code only
      country: countryName(a.countryCode), zip: a.zip, phone: a.phone, name: [a.firstName, a.lastName].filter(Boolean).join(" ") || null, province_code: a.zoneCode,
      country_code: a.countryCode, country_name: countryName(a.countryCode), default: true,
    } : null,
  };
}

/** The order's discounts as Shopify's discount applications, the ones that take money off lines first (their index is the one line allocations name). */
function discountApplications(d: OrderData) {
  const rows = [...d.discounts].sort((a, b) => Number(a.row.kind === "free_shipping") - Number(b.row.kind === "free_shipping"));
  const percent = (p: string) => { const n = Number(p); return Number.isInteger(n) ? `${n}.0` : String(n); };
  return rows.map(({ row, method, appliesTo, title }) => {
    const shipping = row.kind === "free_shipping";
    const percentage = shipping || row.percentOff !== null;
    const base = {
      target_type: shipping ? "shipping_line" : "line_item",
      type: row.discountCodeId === null ? "manual" : method === "automatic" ? "automatic" : "discount_code",
      value: shipping ? "100.0" : percentage ? percent(row.percentOff!) : price(row.amountMinor, d.currency),
      value_type: percentage ? "percentage" : "fixed_amount", allocation_method: "across", target_selection: appliesTo && appliesTo !== "all" ? "entitled" : "all",
    };
    // A draft order's discount has no code or title in Archway (its row's code is "DRAFT"): a manual application with none.
    if (base.type === "discount_code") return { ...base, code: row.code };
    return { ...base, title: base.type === "manual" ? null : title ?? row.code, description: base.type === "manual" ? null : title ?? row.code };
  });
}

/**
 * The keys a line item has wherever Shopify sends one (an order, a fulfilment, a refund). `quantity` is the caller's: the line's on an order, the units
 * shipped on a fulfilment. A line's discount is one sum in Archway, so it is allocated whole to the first application that takes money off lines.
 */
/** An imported order's source_name: Shopify's own when the file stated it (src/importer/writes.ts), else "import", so it never reads as a web sale. */
const importedSourceName = (o: OrderRow) => {
  const stated = (o.shopifyHistory as { sourceName?: unknown } | null)?.sourceName;
  return typeof stated === "string" && stated.trim() ? stated.trim() : "import";
};
function lineItem(d: OrderData, s: LineState, quantity: number, lineApplication: number, shopUnit?: bigint) {
  const l = s.line;
  const { unitMinor, discountMinor } = linePrice(d.order, l);
  const shop = d.shopLinePrices.get(l.id);
  const v = l.variantId ? d.catalog.variants.get(l.variantId) : undefined;
  const p = l.productId ? d.catalog.products.get(l.productId) : undefined;
  const cur = d.currency;
  const duty = d.lineDuties.get(l.id);
  const dutySet = duty ? d.money(duty.dutyMinor) : null;
  const duties = duty && dutySet ? [{
    id: derivedId(`duty:${l.id}`),
    harmonized_system_code: duty.customs ? duty.customs.hsCode : v?.hsCode ?? null,
    country_code_of_origin: duty.customs ? duty.customs.countryOfOrigin : v?.countryOfOrigin ?? null,
    shop_money: dutySet.shop_money,
    presentment_money: dutySet.presentment_money,
    tax_lines: taxLines(duty.importTaxMinor, cur, d.money(duty.importTaxMinor), "Import tax"),
    admin_graphql_api_id: gid("Duty", derivedLegacyId(`duty:${l.id}`)),
  }] : [];
  return {
    id: derivedId(l.id), variant_id: v ? Number(v.legacyId) : null, title: l.productTitle, quantity, sku: l.sku, variant_title: variantTitleOf(l.variantTitle),
    vendor: p?.vendor || null, fulfillment_service: "manual", product_id: p ? Number(p.legacyId) : null, requires_shipping: l.requiresShipping,
    taxable: v?.taxable ?? true, gift_card: l.isGiftCard ?? p?.isGiftCard ?? false, name: lineName(l.productTitle, l.variantTitle), // the line's own flag (db/0733) when the source stated one
    variant_inventory_management: v?.inventoryTracked ? "shopify" : null, properties: properties(l.attributes), product_exists: p !== undefined,
    fulfillable_quantity: d.order.status === "cancelled" ? 0 : s.remaining, grams: v?.weightGrams ?? 0, price: price(unitMinor, cur),
    total_discount: price(discountMinor, cur), fulfillment_status: s.fulfilled === 0 ? null : s.fulfilled >= s.ordered ? "fulfilled" : "partial",
    price_set: d.money(unitMinor, shopUnit ?? shop?.unit), total_discount_set: d.money(discountMinor, shop?.discount),
    discount_allocations: (discountMinor > 0n || (shop?.discount ?? 0n) > 0n) && lineApplication >= 0
      ? [{ amount: price(discountMinor, cur), discount_application_index: lineApplication, amount_set: d.money(discountMinor, shop?.discount) }] : [],
    duties,
    admin_graphql_api_id: gid("LineItem", l.id), tax_lines: taxLines(l.taxMinor, cur, d.money(l.taxMinor, shop?.tax)),
  };
}
const lineApplicationOf = (d: OrderData) => discountApplications(d).findIndex((a) => a.target_type === "line_item");

function fulfillmentResource(d: OrderData, f: FulfillmentRow) {
  const at = d.fulfillments.findIndex((x) => x.id === f.id);
  const index = lineApplicationOf(d);
  const lines = d.fulfillmentLines.filter((fl) => fl.fulfillmentId === f.id).flatMap((fl) => {
    const s = d.states.find((x) => x.line.id === fl.orderLineId);
    return s ? [lineItem(d, s, fl.quantity, index, d.shopFulfillments.get(`${f.id}:${fl.orderLineId}`)?.unit)] : [];
  });
  return {
    id: f.legacyId !== null ? Number(f.legacyId) : derivedId(f.id), order_id: Number(d.order.legacyId), status: f.status, created_at: iso(f.createdAt), service: f.provider,
    updated_at: iso(f.updatedAt), tracking_company: f.trackingCompany, shipment_status: f.shipmentStatus, location_id: derivedId(f.locationId),
    origin_address: null, // Archway keeps no ship-from address on a fulfilment
    email: d.order.email, destination: restAddress(d.order.shippingAddress), line_items: lines, tracking_number: f.trackingNumber,
    tracking_numbers: f.trackingNumber ? [f.trackingNumber] : [], tracking_url: f.trackingUrl, tracking_urls: f.trackingUrl ? [f.trackingUrl] : [],
    receipt: {}, // no carrier receipt is kept
    name: `${displayOrderName(d.order)}.${at + 1}`, admin_graphql_api_id: gid("Fulfillment", f.legacyId ?? f.id),
  };
}

const TX_KIND: Record<TransactionRow["kind"], string> = { authorization: "authorization", capture: "capture", sale: "sale", void: "void", refund: "refund", dispute: "refund", manual: "sale" };
const TX_STATUS: Record<TransactionRow["status"], string> = { pending: "pending", succeeded: "success", failed: "failure" };

function transactionResource(d: OrderData, t: TransactionRow) {
  const cur = lower(t.currency);
  const shop = d.order.shopCurrency?.trim() ?? cur;
  const amount = shopifyTransactionAmount(d.order, t);
  const parent = t.kind === "refund" ? d.transactions.find((x) => (x.kind === "sale" || x.kind === "capture") && x.status === "succeeded") : undefined;
  return {
    id: derivedId(t.id), order_id: Number(d.order.legacyId), kind: TX_KIND[t.kind], gateway: t.provider, status: TX_STATUS[t.status],
    message: null, created_at: iso(t.createdAt), test: false, // Archway keeps no gateway message, and no mark of a test payment
    authorization: t.provider === "stripe" ? t.stripeObjectId : null, location_id: null, user_id: null, parent_id: parent ? derivedId(parent.id) : null,
    processed_at: iso(t.createdAt), device_id: null, error_code: null, source_name: "web", receipt: {}, amount: price(amount, cur), currency: cur,
    ...(d.refundLedger ? { amount_set: d.money(amount, d.refundLedger.shop.transactions.get(t.id)) } : {}),
    payment_id: t.stripeObjectId, // the payment provider's id for it (a Stripe object id, or the gift card ledger entry)
    total_unsettled_set: { presentment_money: { amount: price(0n, cur), currency: cur }, shop_money: { amount: price(0n, shop), currency: shop } },
    manual_payment_gateway: t.provider === "manual", amount_rounding: null, admin_graphql_api_id: gid("OrderTransaction", t.id),
  };
}

/**
 * One refund (a RefundGroup) as Shopify's REST Refund. Its lines carry what was refunded for each (subtotal and tax); refunded shipping, and any
 * amount the lines and shipping do not explain (a refund of an amount, or one capped below its lines), are order_adjustments of Shopify's kinds.
 * Its transactions are every tender it paid back, one each, in its latest state.
 */
function refundDuties(
  d: OrderData,
  refundDuty: bigint,
  shopDuty: bigint | undefined,
  refundedLines: readonly { orderLineId: string; quantity: number }[],
) {
  if (refundDuty <= 0n) return [];
  const lineTargets = refundedLines.flatMap((rl) => {
    const state = d.states.find((s) => s.line.id === rl.orderLineId);
    const entry = d.lineDuties.get(rl.orderLineId);
    if (!state || !entry || entry.dutyMinor <= 0n || rl.quantity <= 0) return [];
    const rest = Math.max(0, state.line.quantity - rl.quantity);
    const weight = allocateByWeight(entry.dutyMinor, [BigInt(rl.quantity), BigInt(rest)])[0];
    return weight > 0n ? [{ id: rl.orderLineId, weight }] : [];
  });
  const candidates = lineTargets.length ? lineTargets : d.states.flatMap((s) => {
    const entry = d.lineDuties.get(s.line.id);
    return entry && entry.dutyMinor > 0n ? [{ id: s.line.id, weight: entry.dutyMinor }] : [];
  });
  if (!candidates.length) {
    return [{ duty_id: derivedId(`duty:${d.order.id}`), amount_set: d.money(refundDuty, shopDuty) }];
  }
  const weights = candidates.map((c) => c.weight);
  const shares = allocateByWeight(refundDuty, weights);
  const shopShares = shopDuty !== undefined ? allocateByWeight(shopDuty, weights) : null;
  return candidates.flatMap((c, i) => (shares[i] > 0n || (shopShares?.[i] ?? 0n) > 0n
    ? [{ duty_id: derivedId(`duty:${c.id}`), amount_set: d.money(shares[i], shopShares?.[i]) }]
    : []));
}

function refundResource(d: OrderData, g: RefundGroup) {
  const cur = d.currency;
  const index = lineApplicationOf(d);
  const { lines, duty, shipping, adjustment: discrepancy } = d.refundLedger?.parts.get(g.key)
    ?? refundParts(d.order, g, d.refundLines, d.states, d.returnRefunds);
  const market = d.refundLedger?.shop.refunds.get(g.key);
  const refundDuty = duty.subtotal;
  const refundDutyShop = market?.duty.subtotal;
  const refundLineItems = lines.flatMap((rl) => {
    const s = d.states.find((x) => x.line.id === rl.orderLineId);
    if (!s) return [];
    // A listed order's refund lines keep their tax apart from their subtotals (Codex IMPREV6 #5), and its prices hold it: so does the subtotal.
    const shop = market?.lines.get(rl.key);
    const subtotal = pricesHoldTax(d.order) || listedWithTax(d.order) ? sumMinor([rl.subtotal, rl.tax]) : rl.subtotal;
    return [{
      id: derivedId(rl.key), quantity: rl.quantity, line_item_id: derivedId(rl.orderLineId), location_id: rl.locationId ? derivedId(rl.locationId) : null,
      restock_type: rl.restockType, subtotal: Number(price(subtotal, cur)), total_tax: Number(price(rl.tax, cur)),
      subtotal_set: shop ? d.money(rl.subtotal, shop.subtotal) : d.money(subtotal),
      total_tax_set: d.money(rl.tax, shop?.tax), line_item: lineItem(d, s, s.line.quantity, index),
    }];
  });
  const adjustment = (kind: "shipping_refund" | "refund_discrepancy", part: RefundMoneyPart, shop?: RefundMoneyPart) => ({
    id: derivedId(`${g.anchor.id}:${kind}`), order_id: Number(d.order.legacyId), refund_id: derivedId(g.anchor.id),
    amount: price(negateMinor(part.subtotal), cur), tax_amount: price(negateMinor(part.tax), cur),
    kind, reason: kind === "shipping_refund" ? "Shipping refund" : "Refund discrepancy",
    amount_set: d.money(negateMinor(part.subtotal), shop && subtractMinor(0n, shop.subtotal)),
    tax_amount_set: d.money(negateMinor(part.tax), shop && subtractMinor(0n, shop.tax)),
  });
  const adjustments = [
    ...(shipping.subtotal > 0n ? [adjustment("shipping_refund", shipping, market?.shipping)] : []),
    ...(discrepancy.subtotal !== 0n || discrepancy.tax > 0n || (market && (market.adjustment.subtotal !== 0n || market.adjustment.tax !== 0n)) ? [adjustment("refund_discrepancy", discrepancy, market?.adjustment)] : []),
  ];
  const at = g.rows.reduce((first, r) => (r.createdAt < first ? r.createdAt : first), g.anchor.createdAt);
  return {
    id: derivedId(g.anchor.id), order_id: Number(d.order.legacyId), created_at: iso(at), note: g.anchor.reason, user_id: null, processed_at: iso(at),
    duties: refundDuties(d, refundDuty, refundDutyShop, lines), total_duties_set: d.money(refundDuty, refundDutyShop),
    return: null,
    refund_shipping_lines: [], // a refunded shipping amount is the shipping_refund adjustment below, as Shopify's older refunds carry it
    restock: lines.some((rl) => rl.restockType !== "no_restock"), admin_graphql_api_id: gid("Refund", g.anchor.id),
    order_adjustments: adjustments, refund_line_items: refundLineItems, transactions: refundTransactions(g, d.transactions).map((t) => transactionResource(d, t)),
  };
}

function orderResource(d: OrderData, cartToken: string | null) {
  const { order: o, currency: cur, money } = d;
  const current = currentTotal(o, d.edits);
  const shownTotal = displayCurrentTotal(o, d.edits, d.refunds, d.refundLines);
  // A native order's current money is one computation (orders/edit.ts currentOrderMoney), Admin GraphQL's too; an imported order's is as before.
  const now = o.source === null ? currentOrderMoney(o, d.edits, d.refunds, d.refundLines, new Map(d.states.map((s) => [s.line.id, s.line.unitPriceMinor]))) : null;
  const currentTax = now?.taxMinor ?? positiveMinor(subtractMinor(o.taxMinor, refundedTax(o, d.refunds, d.refundLines)));
  const applications = discountApplications(d);
  const lineApplication = applications.findIndex((a) => a.target_type === "line_item");
  const gateways = paymentGatewayNames(d.transactions);
  const terms = o.manualPaymentTerms;
  const template = terms && termsTemplates.find(t => t.id === terms.templateId);
  const method = o.shippingMethod as { title?: string } | null;
  const shown = orderPrices(o, d.states.map((s) => s.line));
  const shipping = money(shown.shippingMinor, shown.shippingMinor === o.shippingMinor ? o.shopShippingMinor : null);
  const linesMinor = shown.subtotalMinor === o.subtotalMinor ? o.shopSubtotalMinor : null;
  const discountMinor = shown.discountMinor === o.discountMinor ? o.shopDiscountMinor : null;
  const discounts = money(shown.discountMinor, discountMinor);
  const totalTaxMinor = sumMinor([o.taxMinor, o.importTaxMinor]);
  const tax = money(totalTaxMinor, o.importTaxMinor === 0n ? o.shopTaxMinor : null);
  const liveRefunds = d.refunds.filter((r) => r.status !== "failed");
  const currentDutyMinor = now?.dutyMinor ?? positiveMinor(subtractMinor(o.dutyMinor, ...liveRefunds.map((r) => r.dutyMinor)));
  const currentCustomsFeeMinor = now?.customsFeeMinor ?? positiveMinor(subtractMinor(o.customsFeeMinor, ...liveRefunds.map((r) => r.customsFeeMinor)));
  const originalDutiesSet = o.dutyMinor > 0n ? money(o.dutyMinor) : null;
  const currentDutiesSet = o.dutyMinor > 0n ? money(currentDutyMinor) : null;
  const originalAdditionalFeesSet = o.customsFeeMinor > 0n ? money(o.customsFeeMinor) : null;
  const currentAdditionalFeesSet = o.customsFeeMinor > 0n ? money(currentCustomsFeeMinor) : null;
  const orderTaxLines = o.importTaxMinor > 0n
    ? taxLines(o.importTaxMinor, cur, money(o.importTaxMinor), "Import tax")
    : taxLines(o.taxMinor, cur, tax);
  // A native order's current subtotal is currentOrderMoney's. An imported order's subtotals are Shopify's (importedSubtotals), Admin GraphQL's too,
  // or, when they are not known, both m1/v1's, computed as m1/v1 did (orderSubtotals).
  const { placed: subtotal, current: edited } = (o.source === null ? null : importedSubtotals(o, d.states.map((s) => s.line), d.refunds, d.refundLines))
    ?? orderSubtotals(o, current, shown);
  const currentSubtotal = now?.subtotal ?? edited;
  const currentShipping = now ? money(now.shippingMinor, now.shop?.shipping ?? null) : shipping;
  const currentDiscounts = now ? money(now.discountMinor, now.discountMinor === o.discountMinor ? o.shopDiscountMinor : null) : discounts;
  const charged = subtractMinor(shown.shippingMinor, shown.shippingDiscountMinor);
  const chargedSet = shown.shippingDiscountMinor > 0n ? money(charged) : shipping;
  const shippingLine = method ? {
    id: derivedId(`shipping:${o.id}`), carrier_identifier: null, code: method.title ?? null, current_discounted_price_set: chargedSet,
    discounted_price: price(charged, cur), discounted_price_set: chargedSet, is_removed: false, phone: null,
    price: price(shown.shippingMinor, cur), price_set: shipping, requested_fulfillment_service_id: null, source: "shopify", title: method.title ?? null,
    tax_lines: [], // shipping tax is inside the order's one tax amount
    discount_allocations: [],
  } : null;
  const zero = money(0n);
  const lineItems = d.states.map((s) => ({
    ...lineItem(d, s, s.line.quantity, lineApplication),
    attributed_staffs: [], current_quantity: s.currentQuantity, sales_line_item_group_id: orderLineGroupId(s.line) === null ? null : derivedId(s.line.id),
    selling_plan_id: s.line.sellingPlanId === null ? null : Number(s.line.sellingPlanId),
  }));
  return {
    id: Number(o.legacyId), admin_graphql_api_id: gid("Order", o.legacyId),
    app_id: null, browser_ip: null, // Archway records neither the app nor the browser address an order came from
    buyer_accepts_marketing: d.owner?.customer.acceptsMarketing ?? false, cancel_reason: o.cancelReason, cancelled_at: iso(o.cancelledAt),
    cart_token: cartToken, checkout_token: null,
    client_details: null, closed_at: o.status === "closed" ? iso(o.updatedAt) : null, confirmation_number: null, confirmed: true, // stock is committed when the order is made
    contact_email: o.email, created_at: iso(o.createdAt), currency: cur, current_shipping_price_set: currentShipping,
    current_subtotal_price: price(currentSubtotal.minor, cur),
    current_subtotal_price_set: money(currentSubtotal.minor, currentSubtotal.shopMinor),
    current_total_additional_fees_set: currentAdditionalFeesSet, current_total_discounts: price(now?.discountMinor ?? shown.discountMinor, cur), current_total_discounts_set: currentDiscounts,
    current_total_duties_set: currentDutiesSet, current_total_price: price(shownTotal, cur), current_total_price_set: money(shownTotal, shownTotal === o.totalMinor ? o.shopTotalMinor : null),
    current_total_tax: price(currentTax, cur), current_total_tax_set: money(currentTax, now?.shop?.tax ?? (currentTax === o.taxMinor && o.importTaxMinor === 0n ? o.shopTaxMinor : null)),
    customer_locale: null, device_id: null, // no locale or point-of-sale device is recorded
    discount_codes: d.discounts.filter((x) => x.row.discountCodeId !== null && x.method !== "automatic").map(({ row }) => ({
      code: row.code, amount: price(row.amountMinor, cur), type: row.kind === "free_shipping" ? "shipping" : row.percentOff !== null ? "percentage" : "fixed_amount",
    })),
    duties_included: false, email: o.email, estimated_taxes: false, financial_status: o.financialStatus,
    fulfillment_status: o.fulfillmentStatus === "unfulfilled" ? null : shopifyFulfillment(o),
    landing_site: null, landing_site_ref: null, location_id: null, merchant_business_entity_id: null, merchant_of_record_app_id: null, // not recorded
    name: displayOrderName(o), note: o.note, note_attributes: properties(o.attributes), number: d.position, order_number: o.number,
    order_status_url: null, // The bearer credential for one order is added at send time and never enters the stored delivery body.
    original_total_additional_fees_set: originalAdditionalFeesSet, original_total_duties_set: originalDutiesSet, payment_gateway_names: gateways, phone: o.phone,
    po_number: null, presentment_currency: cur, processed_at: iso(o.placedAt), reference: null, referring_site: null, source_identifier: null,
    source_name: o.source !== null ? importedSourceName(o) : o.draftOrderId ? "shopify_draft_order" : o.subscriptionContractId && o.stripeInvoiceId ? "subscription_contract" : "web", source_url: null,
    subtotal_price: price(subtotal.minor, cur), subtotal_price_set: money(subtotal.minor, subtotal.shopMinor),
    tags: o.tags.join(", "), tax_exempt: d.owner?.customer.taxExempt ?? false, tax_lines: orderTaxLines,
    taxes_included: shownTaxesIncluded(o),
    test: false, token: null, // Archway's order-status access is a signed link, not an order token
    total_cash_rounding_payment_adjustment_set: zero, total_cash_rounding_refund_adjustment_set: zero, // Archway does no cash rounding
    total_discounts: price(shown.discountMinor, cur), total_discounts_set: discounts,
    total_line_items_price: price(shown.subtotalMinor, cur), total_line_items_price_set: money(shown.subtotalMinor, linesMinor),
    total_outstanding: price(current > o.capturedMinor ? current - o.capturedMinor : 0n, cur), total_price: price(shopifyTotalMinor(o), cur), total_price_set: money(shopifyTotalMinor(o), o.shopTotalMinor),
    total_shipping_price_set: shipping, total_tax: price(totalTaxMinor, cur), total_tax_set: tax,
    total_tip_received: price(o.tipMinor, cur),
    total_weight: d.states.reduce((n, s) => n + (s.line.variantId ? d.catalog.variants.get(s.line.variantId)?.weightGrams ?? 0 : 0) * s.ordered, 0),
    updated_at: iso(o.updatedAt), user_id: null, billing_address: restAddress(o.billingAddress), customer: customerResource(d.owner, cur),
    discount_applications: applications, fulfillments: d.fulfillments.map((f) => fulfillmentResource(d, f)),
    line_items: lineItems,
    payment_terms: terms && template ? {
      id: derivedId(terms.id), payment_terms_name: template.name, payment_terms_type: template.type.toLowerCase(),
      due_in_days: template.days, created_at: terms.createdAt, updated_at: terms.updatedAt, can_pay_early: true,
      payment_schedules: [{
        id: derivedId(terms.id), payment_terms_id: derivedId(terms.id), reference_id: Number(o.legacyId), reference_type: "Order",
        issued_at: terms.issuedAt, due_at: terms.dueAt, completed_at: terms.completedAt, amount: price(current, o.currency),
        currency: o.currency, created_at: terms.createdAt, updated_at: terms.updatedAt,
      }],
    } : null,
    refunds: d.refundGroups.filter((g) => g.rows.some((r) => r.status === "succeeded")).map((g) => refundResource(d, g)), shipping_address: restAddress(o.shippingAddress),
    shipping_lines: shippingLinesOf(d, shippingLine, shown.shippingMinor, charged),
    returns: [], // returns go out on their own topics
    line_item_groups: lineItems.flatMap(({ id, sales_line_item_group_id: groupId }) => groupId === null ? [] : [{ id: groupId, parent_line_item_id: id }]),
  };
}

/**
 * The order's shipping lines: one per shipment of a split order (db/0893), else the order's one. A split order's shipments share the order's
 * shipping as shown, and what was charged for it, in proportion to what each was charged, so they add up to the order's.
 */
function shippingLinesOf<L extends { id: number; code: string | null; title: string | null }>(d: OrderData, line: L | null, shownMinor: bigint, chargedMinor: bigint) {
  if (!line) return [];
  if (d.shipments.length < 2) return [line];
  const weights = d.shipments.map((m) => m.priceMinor);
  const prices = allocateByWeight(shownMinor, weights);
  const charged = allocateByWeight(chargedMinor, weights);
  return d.shipments.map((m, i) => {
    const chargedSet = d.money(charged[i], null);
    return {
      ...line, id: derivedId(`shipping:${d.order.id}:${m.groupKey}`), code: m.title, title: m.title,
      price: price(prices[i], d.currency), price_set: d.money(prices[i], null), discounted_price: price(charged[i], d.currency), discounted_price_set: chargedSet, current_discounted_price_set: chargedSet,
    };
  });
}

function orderEditResource(order: OrderRow, edit: typeof orderEdits.$inferSelect) {
  const delta = (c: OrderEditChange) => c.toQuantity - c.fromQuantity;
  return {
    order_edit: {
      id: derivedId(edit.id), app_id: null, created_at: iso(edit.createdAt), committed_at: iso(edit.createdAt), // an Archway edit is committed when it is made
      notify_customer: false, order_id: Number(order.legacyId), staff_note: edit.note ?? "", user_id: null,
      line_items: {
        additions: edit.changes.filter((c) => delta(c) > 0).map((c) => ({ id: derivedId(c.lineId), delta: delta(c) })),
        removals: edit.changes.filter((c) => delta(c) < 0).map((c) => ({ id: derivedId(c.lineId), delta: -delta(c) })),
      },
      // An Archway edit changes quantities and lines only: no discount, shipping line or address.
      discounts: { line_item: { additions: [], removals: [] } }, shipping_lines: { additions: [], removals: [] }, shipping_address: { changed: false },
    },
  };
}

async function draftResource(ctx: RenderContext, d: DraftRow) {
  const cur = lower(d.currency);
  const gross = draftGrossAmounts(d);
  const [owner, catalog, completed] = await Promise.all([
    // A draft names its customer, or only an email that completing the draft would match to one.
    customerOf(ctx, { id: d.customerId, email: d.customerId ? null : d.email }),
    catalogOf(ctx, d.lines.map((l) => l.variantId), d.lines.map((l) => l.productId)),
    d.completedOrderId ? orderByUuid(ctx, d.completedOrderId) : null,
  ]);
  const lines = d.lines.map((l, i) => {
    const v = l.variantId ? catalog.variants.get(l.variantId) : undefined;
    const p = l.productId ? catalog.products.get(l.productId) : undefined;
    // A draft line has no id of its own in Archway: its place in the draft names it.
    const id = derivedId(`${d.id}:${i}`);
    return {
      id, variant_id: v ? Number(v.legacyId) : null, product_id: p ? Number(p.legacyId) : null, title: l.title, variant_title: variantTitleOf(l.variantTitle), sku: l.sku,
      vendor: p?.vendor || null, quantity: l.quantity, requires_shipping: l.requiresShipping, taxable: v?.taxable ?? true, gift_card: p?.isGiftCard ?? false,
      fulfillment_service: "manual", grams: v?.weightGrams ?? 0, tax_lines: [], applied_discount: null, // the draft's tax and discount are order-level
      name: lineName(l.title, l.variantTitle), properties: properties(l.attributes ?? []), custom: l.variantId === null, price: price(l.unitPriceMinor, cur), admin_graphql_api_id: gid("DraftOrderLineItem", id),
    };
  });
  return {
    id: Number(d.legacyId), note: d.note, email: d.email, taxes_included: d.taxesIncluded, currency: cur, invoice_sent_at: null, // Archway sends no draft invoice e-mail
    created_at: iso(d.createdAt), updated_at: iso(d.updatedAt), tax_exempt: owner?.customer.taxExempt ?? false, completed_at: iso(d.completedAt), name: `#D${d.number}`,
    "allow_discount_codes_in_checkout?": false, // the payment link carries the draft's own discount and takes no code
    "b2b?": false, status: d.status, line_items: lines, api_client_id: null, shipping_address: restAddress(d.shippingAddress), billing_address: restAddress(d.billingAddress),
    invoice_url: d.paymentUrl, created_on_api_version_handle: null,
    // The draft's discount is an amount with no title or description.
    applied_discount: d.discountMinor > 0n ? { description: null, value: price(d.discountMinor, cur), title: null, amount: price(d.discountMinor, cur), value_type: "fixed_amount" } : null,
    order_id: completed ? Number(completed.legacyId) : null,
    shipping_line: d.shippingTitle !== null ? { custom: true, handle: null, title: d.shippingTitle, price: price(gross.shippingMinor, cur) } : null,
    tax_lines: d.taxMinor > 0n ? [{ rate: null, title: "Tax", price: price(d.taxMinor, cur) }] : [],
    tags: d.tags.join(", "), note_attributes: [], total_price: price(d.totalMinor, cur), subtotal_price: price(subtractMinor(gross.subtotalMinor, d.discountMinor), cur), total_tax: price(d.taxMinor, cur),
    payment_terms: null, admin_graphql_api_id: gid("DraftOrder", d.legacyId), customer: customerResource(owner, cur),
  };
}

/** Stripe's dispute status in Shopify's words. A `warning_*` status is an inquiry's; one that closed with no chargeback left the money with the shop. */
const disputeStatus = (row: DisputeRow) => {
  if (row.outcome === "won" || row.outcome === "lost") return row.outcome;
  if (row.status === "warning_closed") return "won";
  return row.status.replace(/^warning_/, "");
};

function disputeResource(order: OrderRow, row: DisputeRow) {
  const id = derivedId(row.id);
  return {
    id, admin_graphql_api_id: gid("ShopifyPaymentsDispute", id), order_id: Number(order.legacyId), type: row.kind, amount: price(row.amountMinor, row.currency),
    currency: row.currency, reason: row.reason,
    network_reason_code: null, // Stripe's network reason code is not kept
    status: disputeStatus(row), evidence_due_by: iso(row.evidenceDueBy),
    evidence_sent_on: iso(row.evidenceSentOn),
    finalized_on: iso(row.closedAt), initiated_at: iso(row.openedAt),
  };
}

// ---- renderers --------------------------------------------------------------------------------

/** orders/create, paid, updated, cancelled, fulfilled, partially_fulfilled: the row's `id` is the order's legacy id (a string on orders/create). */
const order: Renderer = async (ctx, payload) => {
  const o = await orderByLegacyId(ctx, legacyOf(payload.id));
  const checkoutId = shopperCheckoutId(o);
  const [data, [checkout]] = await Promise.all([
    orderData(ctx, o),
    checkoutId === null ? [] : ctx.db.select({ cartId: checkouts.cartId }).from(checkouts)
      .where(and(eq(checkouts.orgId, ctx.orgId), eq(checkouts.id, checkoutId))),
  ]);
  // The org and cart UUIDs are identifiers. The hash stays stable across shop key rotations and uses neither cart credential.
  const cartToken = checkout ? publicCartToken(ctx.orgId, checkout.cartId) : null;
  const resource = orderResource(data, cartToken);
  // Reserve the name across all order topics. Only orders/create includes the server assignment.
  resource.note_attributes = resource.note_attributes.filter((a) => a.name !== "checkout_experiments");
  if (ctx.topic === "orders/create" && Object.keys(o.checkoutExperiments).length) {
    resource.note_attributes.push({ name: "checkout_experiments", value: JSON.stringify(o.checkoutExperiments) });
  }
  return withMetafields(ctx, resource, { type: "ORDER", resource: "order", uuid: o.id, legacyId: Number(o.legacyId) });
};

const edited: Renderer = async (ctx, payload) => {
  const editId = (payload.order_edit as { id?: unknown } | undefined)?.id;
  if (typeof editId !== "string") throw new Error("orders/edited row names no edit");
  const [edit] = await ctx.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, ctx.orgId), eq(orderEdits.id, editId)));
  if (!edit) throw new Error(`order edit ${editId} not found`);
  return orderEditResource(await orderByUuid(ctx, edit.orderId), edit);
};

/**
 * refunds/create: the row's `id` is the order's and `refundId` names the refund (a cm__refunds row, or a governed request's id). A row queued before
 * refunds were grouped names one row by its Stripe refund id or gift card refund id; the refund is the one that row belongs to.
 */
const refund: Renderer = async (ctx, payload) => {
  const o = await orderByLegacyId(ctx, legacyOf(payload.id));
  const d = await orderData(ctx, o);
  const named = (r: RefundRow) => typeof payload.refundId === "string" ? r.id === payload.refundId
    : typeof payload.stripeRefundId === "string" ? r.stripeRefundId === payload.stripeRefundId
      : typeof payload.giftCardRefundId === "string" ? r.id === payload.giftCardRefundId || r.giftTransactionId === payload.giftCardRefundId : false;
  const g = d.refundGroups.find((x) => x.key === payload.refundId || x.rows.some(named));
  if (!g) throw new Error(`the refund of order ${o.legacyId} that the row names was not found`);
  return refundResource(d, g);
};

/**
 * fulfillments/create and update: the row's `fulfillmentId` names the fulfilment. A row the Shopify importer queued names only the order and the
 * source's fulfilment id, which Archway does not keep, so it goes out as it was queued.
 */
const fulfillment: Renderer = async (ctx, payload) => {
  if (typeof payload.fulfillmentId !== "string") return payload;
  const [f] = await ctx.db.select().from(fulfillments).where(and(eq(fulfillments.orgId, ctx.orgId), eq(fulfillments.id, payload.fulfillmentId)));
  if (!f) throw new Error(`fulfillment ${payload.fulfillmentId} not found`);
  return fulfillmentResource(await orderData(ctx, await orderByUuid(ctx, f.orderId)), f);
};

const draft: Renderer = async (ctx, payload) => {
  const [d] = await ctx.db.select().from(draftOrders).where(and(eq(draftOrders.orgId, ctx.orgId), eq(draftOrders.legacyId, legacyOf(payload.id))));
  if (!d) throw new Error(`draft order ${String(payload.id)} not found`);
  return draftResource(ctx, d);
};

/** disputes/create and update: the row's `id` is Stripe's dispute id. */
const dispute: Renderer = async (ctx, payload) => {
  const [row] = await ctx.db.select().from(disputes).where(and(eq(disputes.orgId, ctx.orgId), eq(disputes.stripeDisputeId, String(payload.id))));
  if (!row) throw new Error(`dispute ${String(payload.id)} not found`);
  return disputeResource(await orderByUuid(ctx, row.orderId), row);
};

const orderRenderers = {
  "orders/create": order, "orders/paid": order, "orders/updated": order, "orders/cancelled": order, "orders/fulfilled": order, "orders/partially_fulfilled": order,
};

export const isOrderResourceTopic = (topic: string): boolean => Object.hasOwn(orderRenderers, topic);

registerRenderers({
  ...orderRenderers,
  "orders/edited": edited, "refunds/create": refund, "fulfillments/create": fulfillment, "fulfillments/update": fulfillment,
  "draft_orders/create": draft, "draft_orders/update": draft,
  // The draft is gone; Shopify's payload is its id alone.
  "draft_orders/delete": async (_ctx, payload) => ({ id: Number(legacyOf(payload.id)) }),
  "disputes/create": dispute, "disputes/update": dispute,
});
