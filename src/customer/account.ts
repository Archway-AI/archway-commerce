// What a signed-in customer's GraphQL queries read: the customer, their addresses and orders, turned into the objects Shopify's Customer
// Account schema describes. Each function returns plain objects. GraphQL's default field resolver (src/customer/graphql.ts) reads a
// field from the object by name, calls it when it is a function (with the field's arguments), and answers an empty value for a
// required list or connection that the object leaves out.
import { GraphQLError } from "graphql";
import { UserError } from "../admin/input.ts";
import { isUuid, orderMoney } from "../admin-graphql/gids.ts";
import { draftOrdersForAccount } from "./draft-orders.ts";
import { negateMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { linePrice, shopperPrices } from "../orders/imported-refunds.ts";
import { displayOrderName } from "../orders/name.ts";
import { orderLineGroupId } from "../orders/line-item-group.ts";
import { orderedQuantity } from "../orders/state.ts";
import { tickBatch } from "../catalog/loaders.ts";
import { and, asc, desc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { withTx, type Db } from "../db/client.ts";
import {
  customerAddresses, customers, fulfillmentLines, fulfillments, media, orderDiscounts, orderEdits, orderLines, orders, paymentTransactions, refundLines, refunds, shops, variants,
} from "../db/schema.ts";
import { gid, iso, money, parseGid } from "../format.ts";
import { exponentsOf, shopShare, shopSharesInRun } from "../markets/convert.ts";
import type { CustomerDeps } from "./config.ts";
import { orderIdKey, orderStatusLink } from "./crypto.ts";
import type { Principal } from "./store.ts";
import type { MailingAddress } from "../orders/address.ts";
import { listAddresses } from "./addresses.ts";
import { emailState, type EmailMarketingState } from "./consent.ts";
import type { AddressRow } from "./addresses.ts";
import { customerMetafieldFields } from "./account-metafields.ts";
import { customerSubscriptionFields } from "../subscriptions/customer-api.ts";
import { effectiveReturnShippingFeeMinor, evaluateOrderReturnEligibility, loadReturnPolicy } from "../returns/policy.ts";
import { allReasonDefinitions, reasonDefinitionOf } from "../returns/reasons.ts";
import { fenceRefusal } from "../orders/fence.ts";
import { shipmentStock, calculateReturn, listReturns, parseRequestBody, presentReturn,
  returnClaims, returnDetail, shippedReturnLines } from "../returns/store.ts";
import type { ReturnReason } from "../db/schema.ts";
import { products, returns as returnsTable } from "../db/schema.ts";
import { hasStill, stillUrl } from "../catalog/media-view.ts";

export type AccountCtx = {
  db: Db;
  deps: CustomerDeps;
  secret: string;
  principal: Principal;
  /** Per-request memo: a value is read once however many fields ask for it. */
  memo: Map<string, Promise<unknown>>;
};

export const once = <T>(ctx: AccountCtx, key: string, load: () => Promise<T>): Promise<T> => {
  let hit = ctx.memo.get(key) as Promise<T> | undefined;
  if (!hit) ctx.memo.set(key, (hit = load()));
  return hit;
};

const requestBatches = new WeakMap<Map<string, Promise<unknown>>, Map<string, (id: string) => Promise<unknown>>>();

function batcher<V>(ctx: AccountCtx, name: string, load: (ids: string[]) => Promise<Map<string, V>>): (id: string) => Promise<V | undefined> {
  let map = requestBatches.get(ctx.memo);
  if (!map) requestBatches.set(ctx.memo, (map = new Map()));
  let fn = map.get(name) as ((id: string) => Promise<V | undefined>) | undefined;
  if (!fn) {
    fn = tickBatch(load);
    map.set(name, fn as (id: string) => Promise<unknown>);
  }
  return fn;
}

/** An id as a storefront may hand it back: Next.js route parameters keep their percent-encoding, so `gid%3A%2F%2F...` is read as `gid://...`. */
export const plainId = (id: string): string => {
  if (id.startsWith("gid://")) return id;
  try { return decodeURIComponent(id); } catch { return id; }
};

// ---- pagination -----------------------------------------------------------------------------------------

export type PageArgs = { first?: number | null; last?: number | null; after?: string | null; before?: string | null; reverse?: boolean | null };

const encode = (key: string) => Buffer.from(JSON.stringify({ i: key })).toString("base64url");
export const decode = (cursor: string | null | undefined): string | null => {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    return typeof parsed?.i === "string" ? parsed.i : null;
  } catch {
    return null;
  }
};

/** Relay's connection arguments over a list that is already in ascending order. With neither `first` nor `last` a page holds 250, as on the Storefront. */
export function connection<T>(items: T[], args: PageArgs, keyOf: (item: T) => string) {
  let list = args.reverse ? [...items].reverse() : [...items];
  let hasPreviousPage = false;
  let hasNextPage = false;
  const after = decode(args.after);
  if (after !== null) {
    const at = list.findIndex((item) => keyOf(item) === after);
    if (at >= 0) { list = list.slice(at + 1); hasPreviousPage = true; }
  }
  const before = decode(args.before);
  if (before !== null) {
    const at = list.findIndex((item) => keyOf(item) === before);
    if (at >= 0) { list = list.slice(0, at); hasNextPage = true; }
  }
  const first = args.first ?? (args.last == null ? 250 : null);
  if (first != null) {
    if (list.length > first) hasNextPage = true;
    list = list.slice(0, Math.max(0, first));
  }
  if (args.last != null) {
    if (list.length > args.last) hasPreviousPage = true;
    list = list.slice(Math.max(0, list.length - Math.max(0, args.last)));
  }
  const edges = list.map((node) => ({ cursor: encode(keyOf(node)), node }));
  return {
    nodes: list, edges,
    pageInfo: { hasNextPage, hasPreviousPage, startCursor: edges[0]?.cursor ?? null, endCursor: edges.at(-1)?.cursor ?? null },
  };
}

// ---- addresses --------------------------------------------------------------------------------------------

let cachedRegionNames: Intl.DisplayNames | undefined;
const getRegionNames = () => (cachedRegionNames ??= new Intl.DisplayNames(["en"], { type: "region" }));
const countryName = (code: string | null): string | null => {
  if (!code) return null;
  try { return getRegionNames().of(code) ?? code; } catch { return code; }
};

type AddressFields = {
  id: string; firstName: string | null; lastName: string | null; company: string | null; address1: string | null; address2: string | null;
  city: string | null; zoneCode: string | null; countryCode: string | null; zip: string | null; phone: string | null;
};

/** A CustomerAddress object. `formatted` follows Shopify's: the name only on request, the company by default. */
function addressNode(f: AddressFields) {
  const name = [f.firstName, f.lastName].filter(Boolean).join(" ") || null;
  const area = [f.city, [f.zoneCode, f.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return {
    __typename: "CustomerAddress", id: f.id, firstName: f.firstName, lastName: f.lastName, name, company: f.company, address1: f.address1, address2: f.address2,
    city: f.city, zoneCode: f.zoneCode, province: f.zoneCode, countryCode: f.countryCode, territoryCode: f.countryCode, country: countryName(f.countryCode),
    zip: f.zip, phoneNumber: f.phone,
    formattedArea: [f.city, f.zoneCode, countryName(f.countryCode)].filter(Boolean).join(", ") || null,
    formatted: (args: { withName?: boolean | null; withCompany?: boolean | null }) => [
      args.withName ? name : null, args.withCompany === false ? null : f.company, f.address1, f.address2, area, countryName(f.countryCode),
    ].filter((line): line is string => Boolean(line)),
  };
}

export const addressRowNode = (row: AddressRow) => addressNode({
  id: gid("CustomerAddress", row.legacyId) + "?model_name=CustomerAddress", firstName: row.firstName, lastName: row.lastName, company: row.company, address1: row.address1,
  address2: row.address2, city: row.city, zoneCode: row.zoneCode, countryCode: row.countryCode, zip: row.zip, phone: row.phone,
});

/** An order's shipping or billing address, in Shopify's MailingAddress shape. */
export function orderAddressNode(orderLegacyId: bigint, kind: string, a: MailingAddress | null, phone: string | null) {
  if (!a?.address1 && !a?.name) return null;
  return addressNode({
    id: `gid://shopify/${kind}/${orderLegacyId}`, firstName: a.firstName, lastName: a.lastName, company: a.company, address1: a.address1, address2: a.address2,
    city: a.city, zoneCode: a.provinceCode ?? a.province, countryCode: a.countryCode, zip: a.zip, phone: a.phone ?? phone,
  });
}

// ---- orders -----------------------------------------------------------------------------------------------

type OrderRow = typeof orders.$inferSelect;

const FINANCIAL: Record<OrderRow["financialStatus"], string> = {
  pending: "PENDING", authorized: "AUTHORIZED", partially_paid: "PARTIALLY_PAID", paid: "PAID", partially_refunded: "PARTIALLY_REFUNDED", refunded: "REFUNDED", voided: "VOIDED",
};
const FULFILLMENT: Record<OrderRow["fulfillmentStatus"], string> = { unfulfilled: "UNFULFILLED", partial: "PARTIALLY_FULFILLED", fulfilled: "FULFILLED" };
const SHIPMENT_STATUS: Record<string, string> = {
  label_printed: "LABEL_PRINTED", label_purchased: "LABEL_PURCHASED", attempted_delivery: "ATTEMPTED_DELIVERY", ready_for_pickup: "READY_FOR_PICKUP", confirmed: "CONFIRMED",
  in_transit: "IN_TRANSIT", out_for_delivery: "OUT_FOR_DELIVERY", delivered: "DELIVERED", failure: "FAILURE",
};
const CANCEL_REASON: Record<string, string> = { customer: "CUSTOMER", declined: "DECLINED", fraud: "FRAUD", inventory: "INVENTORY", staff: "STAFF", other: "OTHER" };
const FULFILLMENT_RECORD: Record<string, string> = { pending: "PENDING", open: "OPEN", success: "SUCCESS", cancelled: "CANCELLED", failure: "FAILURE" };
const TRANSACTION_KIND: Record<string, string> = { authorization: "AUTHORIZATION", capture: "CAPTURE", sale: "SALE", manual: "SALE", void: "VOID", refund: "REFUND", dispute: "CHANGE" };
const TRANSACTION_STATUS: Record<string, string> = { pending: "PENDING", succeeded: "SUCCESS", failed: "FAILURE" };

/** The link a shopper can open without signing in: it carries a signature of the order, made with the server secret. */
export const statusUrl = (deps: CustomerDeps, secret: string, order: OrderRow) => orderStatusLink(deps.publicUrl, secret, order, deps.now());

export const orderGid = (secret: string, orgId: string, legacyId: bigint) => `${gid("Order", legacyId)}?key=${orderIdKey(secret, orgId, legacyId)}`;

function ownOrder(ctx: AccountCtx) {
  return and(eq(orders.orgId, ctx.principal.orgId), eq(orders.customerId, ctx.principal.customerId));
}

export async function loadOrder(ctx: AccountCtx, legacyId: bigint): Promise<OrderRow | undefined> {
  if (legacyId > 9223372036854775807n) return undefined;
  return once(ctx, `order:${legacyId}`, async () => {
    const [row] = await ctx.db.select().from(orders).where(and(ownOrder(ctx), eq(orders.legacyId, legacyId))).limit(1);
    return row;
  });
}

export async function loadOrderById(ctx: AccountCtx, id: string): Promise<OrderRow | undefined> {
  return once(ctx, `order-id:${id}`, async () => {
    const [row] = await ctx.db.select().from(orders).where(and(ownOrder(ctx), eq(orders.id, id))).limit(1);
    return row;
  });
}

const ORDER_SORT = {
  PROCESSED_AT: orders.placedAt, CREATED_AT: orders.createdAt, UPDATED_AT: orders.updatedAt,
  ORDER_NUMBER: orders.number, TOTAL_PRICE: orders.totalMinor, ID: orders.legacyId,
};

export async function orderConnection(ctx: AccountCtx, args: PageArgs & { sortKey?: string | null; query?: string | null }, contractId?: string) {
  const column = ORDER_SORT[args.sortKey as keyof typeof ORDER_SORT] ?? orders.placedAt;
  const where = and(ownOrder(ctx), contractId ? eq(orders.subscriptionContractId, contractId) : undefined, ...orderFilters(args.query));
  const boundary = async (cursor: string | null | undefined) => {
    const key = decode(cursor);
    const parsed = key ? parseGid(key) : null;
    if (parsed?.type !== "Order" || BigInt(parsed.id) > 9223372036854775807n) return undefined;
    const [row] = await ctx.db.select({ key: sql<string>`${column}::text`, number: orders.number }).from(orders)
      .where(and(where, eq(orders.legacyId, BigInt(parsed.id)))).limit(1);
    return row;
  };
  const [after, before] = await Promise.all([boundary(args.after), boundary(args.before)]);
  const lastOnly = args.first == null && args.last != null;
  const descending = Boolean(args.reverse) !== lastOnly;
  const sort = descending ? desc : asc;
  const afterOp = args.reverse ? sql`<` : sql`>`;
  const beforeOp = args.reverse ? sql`>` : sql`<`;
  const count = Math.min(250, Math.max(0, args.first ?? args.last ?? 250));
  const rows = await ctx.db.select().from(orders).where(and(
    where,
    after && sql`(${column}, ${orders.number}) ${afterOp} (${after.key}, ${after.number})`,
    before && sql`(${column}, ${orders.number}) ${beforeOp} (${before.key}, ${before.number})`,
  )).orderBy(sort(column), sort(orders.number)).limit(count + 1);
  const overflow = rows.length > count;
  if (overflow) rows.pop();
  if (lastOnly) rows.reverse();
  const page = connection(rows.map((o) => orderNode(ctx, o)), lastOnly ? {} : { last: args.last }, (node) => node.id);
  page.pageInfo.hasPreviousPage ||= Boolean(after) || (lastOnly && overflow);
  page.pageInfo.hasNextPage ||= Boolean(before) || (!lastOnly && overflow);
  return page;
}

/** The still picture of a media row, as an image. */
const STILL_COLUMNS = {
  url: sql<string>`${stillUrl(sql`${media}`)}`, alt: media.alt,
  width: sql<number | null>`case when ${media.kind} = 'image' then ${media.width} else ${media.previewWidth} end`,
  height: sql<number | null>`case when ${media.kind} = 'image' then ${media.height} else ${media.previewHeight} end`,
};

type LineEntry = {
  line: typeof orderLines.$inferSelect;
  refundableQuantity: number;
  image: { url: string; alt: string | null; width: number | null; height: number | null } | null;
};

async function linesOf(ctx: AccountCtx, order: OrderRow): Promise<LineEntry[]> {
  return once(ctx, `lines:${order.id}`, async () => {
    const load = batcher<LineEntry[]>(ctx, "order-lines", async (orderIds) => {
      const { orgId } = ctx.principal;
      const [allLines, refundSums] = await Promise.all([
        ctx.db.select().from(orderLines)
          .where(and(eq(orderLines.orgId, orgId), inArray(orderLines.orderId, orderIds))),
        ctx.db.select({
          orderLineId: refundLines.orderLineId,
          refunded: sql<number>`coalesce(sum(${refundLines.quantity}) filter (where ${refunds.status} <> 'failed'), 0)::int`,
        }).from(refundLines)
          .innerJoin(refunds, and(eq(refunds.orgId, refundLines.orgId), eq(refunds.id, refundLines.refundId)))
          .where(and(
            eq(refundLines.orgId, orgId),
            inArray(refundLines.orderId, orderIds),
            inArray(refundLines.restockType, ["CANCEL", "RETURN", "NO_RESTOCK"]),
            sql`${refunds.status} <> 'failed'`,
          ))
          .groupBy(refundLines.orderLineId),
      ]);
      // A line an order edit took to zero is no longer on the order; a line it added is.
      const visible = allLines.filter((l) => l.editedQuantity !== 0);
      const variantIds = [...new Set(visible.flatMap((l) => (l.variantId ? [l.variantId] : [])))];
      const productIds = [...new Set(visible.flatMap((l) => (l.productId ? [l.productId] : [])))];
      const [own, first] = await Promise.all([
        variantIds.length
          ? ctx.db.select({ variantId: variants.id, ...STILL_COLUMNS })
            .from(variants).innerJoin(media, and(eq(media.orgId, variants.orgId), eq(media.id, variants.mediaId)))
            .where(and(eq(variants.orgId, orgId), inArray(variants.id, variantIds), hasStill(sql`${media}`)))
          : Promise.resolve([]),
        productIds.length
          ? ctx.db.select({ productId: media.productId, ...STILL_COLUMNS })
            .from(media).where(and(eq(media.orgId, orgId), inArray(media.productId, productIds), hasStill(sql`${media}`)))
            .orderBy(sql`(${media.kind} = 'image') desc`, asc(media.position))
          : Promise.resolve([]),
      ]);
      const refundedByLine = new Map(refundSums.map((r) => [r.orderLineId, r.refunded]));
      const ownBy = new Map(own.map((m) => [m.variantId, m]));
      const firstBy = new Map<string, (typeof first)[number]>();
      for (const m of first) if (m.productId && !firstBy.has(m.productId)) firstBy.set(m.productId, m);

      const byOrder = new Map<string, LineEntry[]>(orderIds.map((id) => [id, []]));
      for (const line of visible) {
        const ordered = orderedQuantity(line);
        const refundableQuantity = Math.max(0, ordered - (refundedByLine.get(line.id) ?? 0));
        byOrder.get(line.orderId)?.push({
          line,
          refundableQuantity,
          image: (line.variantId && ownBy.get(line.variantId)) || (line.productId && firstBy.get(line.productId)) || null,
        });
      }
      for (const list of byOrder.values()) {
        list.sort((a, b) => a.line.productTitle.localeCompare(b.line.productTitle)
          || a.line.variantTitle.localeCompare(b.line.variantTitle)
          || a.line.id.localeCompare(b.line.id));
      }
      return byOrder;
    });
    return (await load(order.id)) ?? [];
  });
}

type DiscountRow = typeof orderDiscounts.$inferSelect;

const discountsOf = (ctx: AccountCtx, order: OrderRow): Promise<DiscountRow[]> =>
  once(ctx, `discounts:${order.id}`, async () => {
    const load = batcher<DiscountRow[]>(ctx, "order-discounts", async (orderIds) => {
      const rows = await ctx.db.select().from(orderDiscounts)
        .where(and(eq(orderDiscounts.orgId, ctx.principal.orgId), inArray(orderDiscounts.orderId, orderIds)))
        .orderBy(asc(orderDiscounts.code));
      const byOrder = new Map<string, DiscountRow[]>(orderIds.map((id) => [id, []]));
      for (const row of rows) byOrder.get(row.orderId)?.push(row);
      return byOrder;
    });
    return (await load(order.id)) ?? [];
  });

type FulfillmentRow = typeof fulfillments.$inferSelect;
type FulfillmentLineRow = typeof fulfillmentLines.$inferSelect;
type RefundRow = typeof refunds.$inferSelect;
type TransactionRow = typeof paymentTransactions.$inferSelect;

const editDiffOf = async (ctx: AccountCtx, orderId: string): Promise<string> => {
  const load = batcher<string>(ctx, "order-edit-diffs", async (orderIds) => {
    const rows = await ctx.db.select({
      orderId: orderEdits.orderId,
      diff: sql<string>`coalesce(sum(${orderEdits.priceDifferenceMinor}), 0)::text`,
    }).from(orderEdits)
      .where(and(eq(orderEdits.orgId, ctx.principal.orgId), inArray(orderEdits.orderId, orderIds)))
      .groupBy(orderEdits.orderId);
    const byOrder = new Map<string, string>(orderIds.map((id) => [id, "0"]));
    for (const r of rows) byOrder.set(r.orderId, r.diff);
    return byOrder;
  });
  return (await load(orderId)) ?? "0";
};

const fulfillmentsOfOrder = async (ctx: AccountCtx, orderId: string): Promise<{ rows: FulfillmentRow[]; lineRows: FulfillmentLineRow[] }> => {
  const load = batcher<{ rows: FulfillmentRow[]; lineRows: FulfillmentLineRow[] }>(ctx, "order-fulfillments", async (orderIds) => {
    const { orgId } = ctx.principal;
    const rows = await ctx.db.select().from(fulfillments)
      .where(and(eq(fulfillments.orgId, orgId), inArray(fulfillments.orderId, orderIds)))
      .orderBy(asc(fulfillments.createdAt), asc(fulfillments.id));
    const withShipments = [...new Set(rows.map((r) => r.orderId))];
    const lineRows = withShipments.length
      ? await ctx.db.select().from(fulfillmentLines)
        .where(and(eq(fulfillmentLines.orgId, orgId), inArray(fulfillmentLines.orderId, withShipments)))
      : [];
    const byOrder = new Map<string, { rows: FulfillmentRow[]; lineRows: FulfillmentLineRow[] }>(
      orderIds.map((id) => [id, { rows: [], lineRows: [] }]),
    );
    for (const row of rows) byOrder.get(row.orderId)?.rows.push(row);
    for (const line of lineRows) byOrder.get(line.orderId)?.lineRows.push(line);
    return byOrder;
  });
  return (await load(orderId)) ?? { rows: [], lineRows: [] };
};

const refundsOfOrder = async (ctx: AccountCtx, orderId: string): Promise<RefundRow[]> => {
  const load = batcher<RefundRow[]>(ctx, "order-refunds", async (orderIds) => {
    const rows = await ctx.db.select().from(refunds)
      .where(and(eq(refunds.orgId, ctx.principal.orgId), inArray(refunds.orderId, orderIds), eq(refunds.status, "succeeded")))
      .orderBy(asc(refunds.createdAt), asc(refunds.id));
    const byOrder = new Map<string, RefundRow[]>(orderIds.map((id) => [id, []]));
    for (const row of rows) byOrder.get(row.orderId)?.push(row);
    return byOrder;
  });
  return (await load(orderId)) ?? [];
};

const transactionsOfOrder = async (ctx: AccountCtx, orderId: string): Promise<TransactionRow[]> => {
  const load = batcher<TransactionRow[]>(ctx, "order-transactions", async (orderIds) => {
    const rows = await ctx.db.select().from(paymentTransactions)
      .where(and(eq(paymentTransactions.orgId, ctx.principal.orgId), inArray(paymentTransactions.orderId, orderIds)))
      .orderBy(asc(paymentTransactions.createdAt), asc(paymentTransactions.id));
    const byOrder = new Map<string, TransactionRow[]>(orderIds.map((id) => [id, []]));
    for (const row of rows) byOrder.get(row.orderId)?.push(row);
    return byOrder;
  });
  return (await load(orderId)) ?? [];
};

/** A DiscountCodeApplication, the same object whether it is read from the order or from a line's allocation. */
const applicationNode = (order: OrderRow, d: DiscountRow) => ({
  __typename: "DiscountCodeApplication", code: d.code, allocationMethod: "ACROSS", targetSelection: "ALL", targetType: "LINE_ITEM",
  value: d.kind === "percentage" ? { __typename: "PricingPercentageValue", percentage: Number(d.percentOff) } : { __typename: "MoneyV2", ...money(d.amountMinor, order.currency) },
  id: d.id,
});

/**
 * How much of a line's discount each of the order's discounts paid for. Archway stores one amount per discount and one per line, so
 * the line's share is split in proportion to the discounts, the last one taking the rounding. The shares add up to the line's discount.
 */
function allocationsOf(order: OrderRow, line: { discountMinor: bigint }, discounts: DiscountRow[]) {
  const total = discounts.reduce((sum, d) => sum + d.amountMinor, 0n);
  if (line.discountMinor <= 0n || total <= 0n) return [];
  let left = line.discountMinor;
  return discounts.flatMap((d, i) => {
    const share = i === discounts.length - 1 ? left : (line.discountMinor * d.amountMinor) / total;
    left -= share;
    return share > 0n ? [{ __typename: "DiscountAllocation", allocatedAmount: money(share, order.currency), discountApplication: applicationNode(order, d) }] : [];
  });
}

function lineNode(order: OrderRow, entry: Awaited<ReturnType<typeof linesOf>>[number], discounts: DiscountRow[]) {
  const { image } = entry;
  // An order edit may have changed the quantity: the line is shown at its current quantity, with the same share of its discount as when placed.
  const quantity = entry.line.editedQuantity ?? entry.line.quantity;
  const line = { ...entry.line, unitPriceMinor: linePrice(order, entry.line).unitMinor, quantity, discountMinor: (entry.line.discountMinor * BigInt(quantity)) / BigInt(entry.line.quantity) };
  const c = order.currency;
  const before = line.unitPriceMinor * BigInt(line.quantity);
  const after = before - line.discountMinor;
  const groupId = orderLineGroupId(line);
  return {
    __typename: "LineItem", id: `gid://shopify/LineItem/${line.id}`, title: line.productTitle, name: [line.productTitle, line.variantTitle].filter(Boolean).join(" - "),
    presentmentTitle: line.productTitle, presentmentName: line.productTitle, variantTitle: line.variantTitle || null, presentmentVariantTitle: line.variantTitle || null,
    sku: line.sku, quantity: line.quantity, refundableQuantity: entry.refundableQuantity, soldQuantity: line.quantity, requiresShipping: line.requiresShipping,
    productId: null, variantId: null, price: money(line.unitPriceMinor, c), totalPrice: money(after, c), totalPriceBeforeDiscounts: money(before, c), totalPriceWithDiscounts: money(after, c),
    currentTotalPrice: money(after, c), soldTotalPrice: money(before, c), soldDiscountedTotalPrice: money(after, c), totalDiscount: money(line.discountMinor, c),
    // A bundle line is its own group: Shopify's LineItemGroup, with the bundle as the parent (db/0023 holds the parts it was sold with).
    group: groupId ? { __typename: "LineItemGroup", id: groupId, title: line.productTitle, quantity: line.quantity, parentLineItemId: `gid://shopify/LineItem/${line.id}`, parentVariantTitle: line.variantTitle || null, isConcrete: true, deliverable: line.requiresShipping } : null,
    groupTitle: groupId ? line.productTitle : null,
    suggestedReturnReasonDefinitions: (a: PageArgs) => connection(allReasonDefinitions().map((d) => ({ __typename: "ReturnReasonDefinition", ...d })), a, (n) => n.id),
    giftCard: false, legacyFee: false, customAttributes: line.attributes, discountAllocations: allocationsOf(order, line, discounts),
    image: image ? { id: null, url: image.url, src: image.url, originalSrc: image.url, transformedSrc: image.url, altText: image.alt, width: image.width, height: image.height } : null,
  };
}

type CalculateReturnInput = { orderId: string; returnLineItems: { lineItemId: string; quantity: number }[] };

export async function calculateAccountReturn(ctx: AccountCtx, input: CalculateReturnInput) {
  const id = parseGid(plainId(input.orderId));
  if (id?.type !== "Order" || BigInt(id.id) > 9223372036854775807n) return null;
  const { orgId, customerId } = ctx.principal;
  try {
    const result = await withTx(ctx.db, async (tx) => {
      const [order] = await tx.select().from(orders).where(and(ownOrder(ctx), eq(orders.legacyId, BigInt(id.id))));
      if (!order) return null;
      const plan = parseRequestBody(order.id, { returnLineItems: input.returnLineItems }, { source: "customer_portal" });
      plan.accountCustomerId = customerId;
      return { order, quote: await calculateReturn(tx, order, plan, ctx.deps.now()) };
    }, { orgId, accessMode: "read only", isolationLevel: "repeatable read" });
    if (!result) return null;
    const { order, quote } = result;
    const bag = orderMoney(order);
    const tax = negateMinor(sumMinor(quote.computedLines.map((line) => line.creditTaxMinor)));
    const subtotal = subtractMinor(negateMinor(quote.returnValueMinor), tax);
    // Existing orders retain allocated net prices but do not always retain which
    // discounts targeted every line. Never infer that split from today's rules.
    const beforeOrderDiscounts = (amount: bigint) => {
      if (order.discountMinor !== 0n) {
        throw new GraphQLError("The order does not record discount targets", { extensions: { code: "UNSUPPORTED_DISCOUNT_BREAKDOWN" } });
      }
      return bag(amount);
    };
    return {
      __typename: "CalculatedReturn",
      financialSummary: {
        __typename: "ReturnFinancialSummary",
        returnSubtotalSet: bag(subtotal),
        returnSubtotalWithCartDiscountSet: bag(subtotal),
        returnSubtotalBeforeTargetAllDiscountsSet: () => beforeOrderDiscounts(subtotal),
        returnOrderLevelDiscountSubtotalSet: () => beforeOrderDiscounts(0n),
        returnTotalTaxSet: bag(tax),
        returnShippingFeeSubtotalSet: bag(quote.returnShippingFeeMinor),
        restockingFeeSubtotalSet: bag(quote.totalRestockingFeeMinor),
        returnTotalSet: bag(quote.netDifferenceMinor),
      },
      returnLineItems: async (args: PageArgs) => {
        const [entries, discounts] = await Promise.all([linesOf(ctx, order), discountsOf(ctx, order)]);
        const byId = new Map(entries.map((entry) => [entry.line.id, entry]));
        return connection(quote.computedLines.map((line) => {
          const net = subtractMinor(line.creditTaxMinor, line.creditMinor);
          return {
            __typename: "CalculatedReturnLineItem",
            lineItem: lineNode(order, byId.get(line.orderLineId)!, discounts),
            quantity: line.quantity,
            subtotalBeforeTargetAllDiscountsSet: () => beforeOrderDiscounts(net),
            subtotalSet: bag(net),
            totalTaxSet: bag(negateMinor(line.creditTaxMinor)),
          };
        }), args, (node) => node.lineItem.id);
      },
    };
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    if (error.status === 404) return null;
    throw new GraphQLError(error.message, { extensions: { code: "BAD_REQUEST", field: error.field } });
  }
}

/** The order as the Customer Account API's `Order`. Sub-objects are functions, so each is read only when a query asks for it. */
export function orderNode(ctx: AccountCtx, order: OrderRow) {
  const { orgId } = ctx.principal;
  const c = order.currency;
  const m = (minor: bigint) => money(minor, c);
  const shown = shopperPrices(order);
  const subtotalAfterDiscounts = subtractMinor(shown.subtotalMinor, order.discountMinor);
  const stored = order.attributes as { key: string; value: string }[];
  return {
    __typename: "Order", id: orderGid(ctx.secret, orgId, order.legacyId), name: displayOrderName(order), number: order.number,
    confirmationNumber: orderIdKey(ctx.secret, orgId, order.legacyId).slice(0, 9).toUpperCase(),
    processedAt: iso(order.placedAt), createdAt: iso(order.createdAt), updatedAt: iso(order.updatedAt),
    cancelledAt: order.status === "cancelled" ? iso(order.cancelledAt ?? order.updatedAt) : null, cancelReason: order.status === "cancelled" ? CANCEL_REASON[order.cancelReason ?? ""] ?? null : null,
    financialStatus: FINANCIAL[order.financialStatus], fulfillmentStatus: FULFILLMENT[order.fulfillmentStatus],
    currencyCode: c, email: order.email, hasEmail: true, phone: order.phone, note: order.note, customAttributes: stored, edited: order.editedAt !== null, requiresShipping: order.shippingAddress !== null,
    statusPageUrl: statusUrl(ctx.deps, ctx.secret, order),
    // What an order edit did to the price counts: the current total is the placed total plus every edit's difference.
    totalPrice: async () => {
      if (order.editedAt === null) return m(order.totalMinor);
      const diff = await editDiffOf(ctx, order.id);
      return m(order.totalMinor + BigInt(diff));
    },
    subtotal: m(subtotalAfterDiscounts), subtotalBeforeDiscounts: m(shown.subtotalMinor), totalShipping: m(shown.shippingMinor),
    totalDiscountedShipping: m(shown.shippingMinor), totalTax: m(order.taxMinor), totalRefunded: m(order.refundedMinor),
    shippingAddress: orderAddressNode(order.legacyId, "MailingAddress", order.shippingAddress, order.phone),
    billingAddress: orderAddressNode(order.legacyId, "BillingAddress", order.billingAddress, order.phone),
    shippingLine: (order.shippingMethod as { title?: string } | null)?.title ? { title: (order.shippingMethod as { title: string }).title, handle: null, originalPrice: m(shown.shippingMinor) } : null,
    lineItems: async (args: PageArgs) => {
      const [entries, discounts] = await Promise.all([linesOf(ctx, order), discountsOf(ctx, order)]);
      return connection(entries.map((e) => lineNode(order, e, discounts)), args, (n) => n.id);
    },
    discountApplications: async (args: PageArgs) => {
      return connection((await discountsOf(ctx, order)).map((d) => applicationNode(order, d)), args, (n) => n.id);
    },
    fulfillments: async (args: PageArgs) => {
      const [{ rows, lineRows }, entries, discounts] = await Promise.all([
        fulfillmentsOfOrder(ctx, order.id),
        linesOf(ctx, order),
        discountsOf(ctx, order),
      ]);
      const nodes = rows.map((f) => ({
        __typename: "Fulfillment", id: `gid://shopify/Fulfillment/${f.id}`, status: FULFILLMENT_RECORD[f.status], createdAt: iso(f.createdAt), updatedAt: iso(f.updatedAt),
        estimatedDeliveryAt: null, isPickedUp: false, requiresShipping: true, latestShipmentStatus: f.shipmentStatus ? SHIPMENT_STATUS[f.shipmentStatus] ?? null : null,
        trackingInformation: f.trackingNumber || f.trackingUrl ? [{ company: f.trackingCompany, number: f.trackingNumber, url: f.trackingUrl }] : [],
        fulfillmentLineItems: (a: PageArgs) => connection(lineRows.filter((l) => l.fulfillmentId === f.id).flatMap((l) => {
          const entry = entries.find((e) => e.line.id === l.orderLineId);
          return entry ? [{ __typename: "FulfillmentLineItem", id: `gid://shopify/FulfillmentLineItem/${f.id}-${l.orderLineId}`, quantity: l.quantity, lineItem: lineNode(order, entry, discounts) }] : [];
        }), a, (n) => n.id),
      }));
      return connection(nodes, args, (n) => n.id);
    },
    refunds: async () => {
      const rows = await refundsOfOrder(ctx, order.id);
      return rows.map((r) => ({ __typename: "Refund", id: `gid://shopify/Refund/${r.id}`, createdAt: iso(r.createdAt), updatedAt: iso(r.createdAt), returnName: null, totalRefunded: m(r.amountMinor) }));
    },
    transactions: async () => {
      const rows = await transactionsOfOrder(ctx, order.id);
      // An order sold in a market holds its shop-currency total beside its own (db/0283). Each receipt's shop money is its share of that total;
      // the succeeded refunds are shared out as a run, so together they never take more or less than the shop total.
      const { shopTotalMinor, shopCurrency: shopC } = order;
      const shopOf = new Map<string, bigint>();
      if (shopTotalMinor !== null && shopC !== null) {
        const ex = exponentsOf(order.currency, shopC);
        const run = rows.filter((t) => t.kind === "refund" && t.status === "succeeded");
        shopSharesInRun(run.map((t) => t.amountMinor), order.totalMinor, shopTotalMinor, order.exchangeRate, ex).forEach((v, i) => shopOf.set(run[i].id, v));
        for (const t of rows) if (!shopOf.has(t.id)) shopOf.set(t.id, shopShare(t.amountMinor, order.totalMinor, shopTotalMinor, order.exchangeRate, ex));
      }
      return rows.map((t) => ({
        __typename: "OrderTransaction", id: `gid://shopify/OrderTransaction/${t.id}`, kind: TRANSACTION_KIND[t.kind], status: TRANSACTION_STATUS[t.status], type: t.provider === "manual" ? "MANUAL" : "UNKNOWN", createdAt: iso(t.createdAt), processedAt: iso(t.createdAt),
        transactionAmount: { presentmentMoney: m(t.amountMinor), shopMoney: shopTotalMinor === null ? m(t.amountMinor) : money(shopOf.get(t.id)!, shopC!) },
      }));
    },
    returns: async (args: PageArgs) => {
      const [rows, entries, discounts] = await Promise.all([listReturns(ctx.db, orgId, { orderId: order.id, limit: 100 }), linesOf(ctx, order), discountsOf(ctx, order)]);
      return connection(rows.map((r) => returnNode(order, r, entries, discounts)), args, (n) => n.id);
    },
    return: ({ id }: { id: string }) => returnForAccount(ctx, id, order.id),
    returnInformation: async () => {
      const [policy, entries, discounts, shipped, claims, barred] = await Promise.all([
        loadReturnPolicy(ctx.db, orgId),
        linesOf(ctx, order),
        discountsOf(ctx, order),
        shippedReturnLines(ctx.db, orgId, order.id),
        returnClaims(ctx.db, orgId, order.id),
        fenceRefusal(ctx.db, order, "return"),
      ]);
      const baseEntries = entries.filter((e) => e.line.addedByReturnId === null);
      const productIds = [...new Set(baseEntries.flatMap((e) => (e.line.productId ? [e.line.productId] : [])))];
      const prodRows = productIds.length
        ? await ctx.db.select({ id: products.id, isFinalSale: products.isFinalSale, tags: products.tags }).from(products)
          .where(and(eq(products.orgId, orgId), inArray(products.id, productIds)))
        : [];
      const now = ctx.deps.now();
      const units = shipmentStock(shipped, claims, order, policy, now);
      const elig = evaluateOrderReturnEligibility({
        policy,
        order,
        lines: baseEntries.map((e) => e.line),
        productsById: new Map(prodRows.map((p) => [p.id, p])),
        returnedByLineId: new Map(Array.from(claims.claimed, ([id, claim]) => [id, claim.used])),
        latestFulfilledAt: shipped.at(-1)?.createdAt ?? null,
        now,
      });
      const entryById = new Map(baseEntries.map((e) => [e.line.id, e]));
      const reasons = new Set<string>();
      const availability = elig.lines.map((line) => {
        const stock = units.get(line.orderLineId);
        const claimed = Math.min(line.quantity, line.alreadyReturnedQuantity);
        const cancelled = claims.claimed.get(line.orderLineId)?.cancelled ?? 0;
        const unfulfilled = Math.max(0, line.quantity - (stock?.shipped ?? 0) - cancelled);
        const left = line.quantity - claimed;
        const available = !barred && line.returnable ? Math.min(left, stock?.eligible ?? 0) : 0;
        const quantityDetails: { reasonCode: string; quantity: number }[] = [];
        const add = (reasonCode: string, quantity: number) => {
          if (quantity <= 0) return;
          reasons.add(reasonCode);
          quantityDetails.push({ reasonCode, quantity });
        };
        add("RETURNED", claimed);
        const waiting = Math.min(left - available, unfulfilled);
        add("UNFULFILLED", waiting);
        add(barred ? "OTHER" : line.nonReturnableReason ?? "RETURN_WINDOW_EXPIRED", left - available - waiting);
        const lineItem = lineNode(order, entryById.get(line.orderLineId)!, discounts);
        return { lineItem, available, unavailable: line.quantity - available, quantityDetails };
      });
      const shipFee = effectiveReturnShippingFeeMinor(policy);
      const fees: Record<string, unknown>[] = [];
      if (shipFee > 0n) {
        fees.push({ __typename: "ReturnShippingFee", title: "Return shipping fee", amountSet: orderMoney(order)(shipFee) });
      }
      return {
        __typename: "OrderReturnInformation",
        hasRestockingFee: policy.restockingFeePercent > 0,
        hasReturnShippingFee: shipFee > 0n,
        hasReturnPromise: policy.returnWindowDays > 0,
        returnFees: fees,
        returnShippingMethodNote: shipFee === 0n ? "Free return shipping" : null,
        returnShippingMethods: [],
        returnableLineItems: (a: PageArgs) => connection(
          availability.filter((line) => line.available > 0).map(({ available, lineItem }) => ({
            __typename: "ReturnableLineItem", quantity: available, lineItem,
          })),
          a, (n) => n.lineItem.id,
        ),
        nonReturnableLineItems: (a: PageArgs) => connection(
          availability.filter((line) => line.unavailable > 0).map(({ unavailable, lineItem, quantityDetails }) => ({
            __typename: "NonReturnableLineItem", quantity: unavailable, lineItem, quantityDetails,
          })),
          a, (n) => n.lineItem.id,
        ),
        nonReturnableSummary: reasons.size
          ? { __typename: "OrderNonReturnableSummary", nonReturnableReasons: [...reasons], summaryMessage: elig.withinWindow ? null : `Return window of ${policy.returnWindowDays} days has expired` }
          : null,
      };
    },
  };
}

/** A return belongs to the signed-in customer through its order. Order.return also accepts the original internal id. */
export async function returnForAccount(ctx: AccountCtx, id: string, orderId?: string) {
  const plain = plainId(id);
  const parsed = parseGid(plain);
  const legacy = parsed?.type === "Return" && parsed.id.length <= 19 ? BigInt(parsed.id) : null;
  const key = legacy !== null && legacy <= 9223372036854775807n ? eq(returnsTable.legacyId, legacy)
    : orderId && isUuid(plain) ? eq(returnsTable.id, plain) : null;
  if (!key) return null;
  return once(ctx, `return:${orderId ?? ""}:${plain}`, async () => {
    const [hit] = await ctx.db.select({ id: returnsTable.id }).from(returnsTable)
      .innerJoin(orders, and(eq(orders.orgId, returnsTable.orgId), eq(orders.id, returnsTable.orderId)))
      .where(and(ownOrder(ctx), orderId ? eq(orders.id, orderId) : undefined, key)).limit(1);
    if (!hit) return null;
    const detail = await returnDetail(ctx.db, ctx.principal.orgId, hit.id);
    const { order } = detail;
    if (order.customerId !== ctx.principal.customerId) return null;
    const [entries, discounts] = await Promise.all([linesOf(ctx, order), discountsOf(ctx, order)]);
    return returnNode(order, presentReturn(detail), entries, discounts);
  });
}

export function returnNode(
  order: OrderRow,
  r: Awaited<ReturnType<typeof listReturns>>[number],
  entries: Awaited<ReturnType<typeof linesOf>>,
  discounts: DiscountRow[],
) {
  const entryById = new Map(entries.map((e) => [e.line.id, e]));
  const events: { __typename: string; id: string; happenedAt: string; title: string; subtitle: string | null; message: string | null }[] = [
    { __typename: "TimelineEvent", id: `${r.id}:requested`, happenedAt: r.requestedAt, title: `Return ${r.name} requested`, subtitle: null, message: r.note },
  ];
  if (r.requestApprovedAt) {
    events.push({ __typename: "TimelineEvent", id: `${r.id}:approved`, happenedAt: r.requestApprovedAt, title: `Return ${r.name} approved`, subtitle: r.isExchange ? "Exchange stock reserved" : null, message: null });
  }
  if (r.declinedAt) {
    events.push({ __typename: "TimelineEvent", id: `${r.id}:declined`, happenedAt: r.declinedAt, title: `Return ${r.name} declined`, subtitle: r.decline?.reason ?? null, message: r.decline?.note ?? null });
  }
  if (r.status === "CANCELED") {
    events.push({ __typename: "TimelineEvent", id: `${r.id}:canceled`, happenedAt: r.updatedAt, title: `Return ${r.name} canceled`, subtitle: null, message: null });
  }
  if (r.closedAt) {
    events.push({ __typename: "TimelineEvent", id: `${r.id}:closed`, happenedAt: r.closedAt, title: `Return ${r.name} closed`, subtitle: null, message: null });
  }
  return {
    __typename: "Return",
    id: r.admin_graphql_api_id,
    name: r.name,
    status: r.status,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    closedAt: r.closedAt,
    decline: r.decline ? { __typename: "ReturnDecline", reason: r.decline.reason, note: r.decline.note } : null,
    returnLineItemsCount: { __typename: "Count", count: r.totalQuantity, precision: "EXACT" },
    tmpReturnLineItemsCount: r.totalQuantity,
    returnLineItems: (a: PageArgs) => connection(
      r.returnLineItems.flatMap((l) => {
        const entry = l.lineItem ? entryById.get(l.lineItem.id) : undefined;
        return entry ? [{
          __typename: "ReturnLineItem",
          id: `gid://shopify/ReturnLineItem/${l.id}`,
          quantity: l.quantity,
          returnReason: l.returnReason,
          returnReasonDefinition: ((d) => (d ? { __typename: "ReturnReasonDefinition", ...d } : null))(reasonDefinitionOf(l.returnReason.toLowerCase() as ReturnReason)),
          lineItem: lineNode(order, entry, discounts),
        }] : [];
      }),
      a, (n) => n.id,
    ),
    exchangeLineItems: (a: PageArgs) => connection(
      r.exchangeLineItems.map((e) => ({
        __typename: "ExchangeLineItem",
        id: `gid://shopify/ExchangeLineItem/${e.id}`,
        quantity: e.quantity,
        title: e.title,
        variantTitle: e.variantTitle,
        variantSku: e.sku,
        variantId: e.variantId,
        productId: e.productId,
        productHasOnlyDefaultVariant: e.variantTitle === "Default Title",
        image: null,
      })),
      a, (n) => n.id,
    ),
    reverseDeliveries: (a: PageArgs) => connection([], a, () => ""),
    timelineEvents: events,
  };
}

export { linesOf as orderLinesForAccount, discountsOf as orderDiscountsForAccount };

// ---- the customer -------------------------------------------------------------------------------------------

type CustomerRow = typeof customers.$inferSelect & { emailState: EmailMarketingState };

export async function loadCustomer(ctx: AccountCtx): Promise<CustomerRow | undefined> {
  const { orgId, customerId } = ctx.principal;
  return once(ctx, "customer", async () => (await ctx.db.select({ ...getTableColumns(customers), emailState }).from(customers)
    .where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))))[0]);
}

const AVATAR = "data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 40 40'%3E%3Ccircle cx='20' cy='20' r='20' fill='%23ccc'/%3E%3C/svg%3E";

export function customerNode(ctx: AccountCtx, c: CustomerRow) {
  const { orgId, customerId } = ctx.principal;
  const addressNodes = async () => (await once(ctx, "addresses", () => listAddresses(ctx.db, orgId, customerId))).map((row) => ({ row, node: addressRowNode(row) }));
  return {
    __typename: "Customer", id: gid("Customer", c.legacyId), firstName: c.firstName, lastName: c.lastName,
    displayName: [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email, imageUrl: AVATAR,
    createdAt: iso(c.createdAt), creationDate: iso(c.createdAt), tags: c.tags, marketCurrencyCode: () => shopCurrency(ctx),
    emailAddress: { emailAddress: c.email, marketingState: c.emailState.toUpperCase() },
    phoneNumber: c.phone && !c.redactedAt ? {
      phoneNumber: c.phone, marketingState: c.smsMarketingState.toUpperCase(),
      smsMarketingConsent: { state: c.smsMarketingState === "not_subscribed" ? "NEVER_SUBSCRIBED" : c.smsMarketingState.toUpperCase() },
    } : null,
    defaultAddress: async () => (await addressNodes()).find((a) => a.row.isDefault)?.node ?? null,
    addresses: async (args: PageArgs & { skipDefault?: boolean | null }) => {
      // A saved address list reads the default first, then the oldest first, as Shopify's does.
      const all = [...(await addressNodes())].sort((x, y) => Number(y.row.isDefault) - Number(x.row.isDefault));
      return connection(all.filter((a) => !(args.skipDefault && a.row.isDefault)).map((a) => a.node), args, (n) => n.id);
    },
    draftOrders: (args: PageArgs & { sortKey?: string | null; query?: string | null }) => draftOrdersForAccount(ctx, args),
    orders: (args: PageArgs & { sortKey?: string | null; query?: string | null }) => orderConnection(ctx, args),
    return: ({ id }: { id: string }) => returnForAccount(ctx, id),
    ...customerMetafieldFields(ctx),
    // Subscription contracts (src/subscriptions): the customer's own, as Shopify's Customer fields.
    ...customerSubscriptionFields(ctx),
  };
}

/**
 * Shopify's order search, the part storefronts use: `name:#1001`, `financial_status:paid`, `fulfillment_status:unfulfilled`,
 * `status:open|closed|cancelled`, and bare words that match the order name or number. Every term must hold. A filter field this
 * does not know is ignored, not matched against: it says nothing about this order.
 */
function orderFilters(query: string | null | undefined) {
  const terms = (query ?? "").match(/(?:[^\s"]+:)?"[^"]*"|\S+/g) ?? [];
  return terms.map((term) => {
    const split = /^([a-z_]+):(.*)$/i.exec(term);
    const raw = (split ? split[2] : term).replace(/^"|"$/g, "").trim().toLowerCase();
    // The order's name is its display name, or `#number` for an order made before names were configurable (displayOrderName), compared in SQL so paging does not depend on a window of rows (REV-21).
    const name = sql`lower(coalesce(${orders.displayName}, '#' || ${orders.number}::text))`;
    if (!split) return raw ? sql`(strpos(${name}, ${raw}) > 0 or ${orders.number}::text = ${raw.replace(/^#/, "")})` : undefined;
    switch (split[1].toLowerCase()) {
      case "name": return sql`(${name} = ${raw} or ${orders.number}::text = ${raw.replace(/^#/, "")})`;
      case "financial_status": return sql`${orders.financialStatus} = ${raw}`;
      case "fulfillment_status": {
        const value = raw === "shipped" ? "fulfilled"
          : Object.entries(FULFILLMENT).find(([, name]) => name.toLowerCase() === raw)?.[0];
        return value ? sql`${orders.fulfillmentStatus} = ${value}` : sql`false`;
      }
      case "status": return sql`${orders.status} = ${raw}`;
      default: return undefined;
    }
  });
}

export async function shopCurrency(ctx: AccountCtx): Promise<string> {
  const [shop] = await once(ctx, "shop", () => ctx.db.select({ currency: shops.currency, name: shops.name }).from(shops).where(eq(shops.orgId, ctx.principal.orgId)));
  return shop?.currency ?? "USD";
}
