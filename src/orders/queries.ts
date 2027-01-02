// Read-only order queries for the admin orders API and the orders page. Both call these, so they show the same thing.
// Every query is scoped by org. Money stays in minor units and goes out as strings (bigint columns), with the currency beside it.
import { shippingLinesOfOrder, shippingLineView } from "./shipping-lines.ts";
import { displayOrderName } from "./name.ts";
import { and, asc, desc, eq, gte, inArray, lte, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Query } from "../admin/list-filters.ts";
import type { Queryable } from "../db/client.ts";
import { customers, disputes, giftCards, media, orderGiftCards, orderDiscounts, orderLines, orders, paymentTransactions, products, refundLines, refunds, returns, variants } from "../db/schema.ts";
import { personalFilter } from "../governance/pii.ts";
import { importedOrderPredicate } from "./common.ts";
import { displayCurrentTotal } from "./edit.ts";
import { keptReturnFees, shopifyTotalMinor, shopifyTotalSql } from "./imported-refunds.ts";
import { outstanding } from "./edit-balance.ts";
import { negateMinor, sumMinor } from "../money/money.ts";
import { returnCapacity } from "../returns/packages.ts";
import { latestAssessment, assessmentView } from "./risk.ts";
import { fenceView } from "./fence.ts";
import { editsOf, fulfillmentOrdersOf, fulfillmentsOf } from "./views.ts";
import { listReturns } from "../returns/store.ts";
import { hasStill, stillUrl } from "../catalog/media-view.ts";

export const FINANCIAL_STATUSES = ["pending", "authorized", "partially_paid", "paid", "partially_refunded", "refunded", "voided"] as const;
export type FinancialStatus = (typeof FINANCIAL_STATUSES)[number];
export const ORDER_STATUSES = ["open", "closed", "cancelled"] as const;
export const FULFILLMENT_STATUSES = ["unfulfilled", "partial", "fulfilled"] as const;
export const IMPORTED_FILTERS = ["true", "false"] as const;
export const RISK_LEVELS = ["LOW", "MEDIUM", "HIGH"] as const;
export const ORDER_SORTS = [
  "date_desc",
  "date_asc",
  "order_desc",
  "order_asc",
  "total_desc",
  "total_asc",
  "customer_asc",
  "customer_desc",
] as const;
export type OrderSort = (typeof ORDER_SORTS)[number];

export class OrderQueryError extends Error {
  readonly status: 400 | 404;
  constructor(status: OrderQueryError["status"], message: string) {
    super(message);
    this.status = status;
  }
}

const iso = (date: Date) => date.toISOString();
const str = (n: bigint) => n.toString();

export type OrderRow = typeof orders.$inferSelect;

/** The money of an order. All amounts are minor units (cents) as strings, in the order's currency. */
const totals = (o: OrderRow) => ({
  ...(o.tipMinor > 0n && { tipMinor: str(o.tipMinor) }),
  subtotalMinor: str(o.subtotalMinor), discountMinor: str(o.discountMinor), shippingMinor: str(o.shippingMinor), taxMinor: str(o.taxMinor),
  // Shopify's total: an imported order's holds what its returns kept as fees (0 on a native order; orders/imported-refunds.ts).
  totalMinor: str(shopifyTotalMinor(o)), capturedMinor: str(o.capturedMinor), refundedMinor: str(o.refundedMinor),
});

/** Whether the order is held and, once a person has ended the hold, how, by whom and why. Null when the order never was. */
export function holdOf(o: OrderRow) {
  if (o.holdReason === null && o.holdResolution === null) return null;
  return {
    reason: o.holdReason, resolution: o.holdResolution,
    resolvedBy: o.holdResolvedBy, resolvedAt: o.holdResolvedAt ? iso(o.holdResolvedAt) : null, note: o.holdResolutionNote,
  };
}

export function summarize(o: OrderRow, lineCount: number) {
  return {
    id: o.id, number: o.number, name: displayOrderName(o), created: iso(o.createdAt), email: o.email, currency: o.currency, totals: totals(o),
    financialStatus: o.financialStatus, fulfillmentStatus: o.fulfillmentStatus, status: o.status, attentionReason: o.attentionReason, hold: holdOf(o), riskLevel: o.riskLevel, lineCount, tags: o.tags,
    ...(o.agentSource ? { source: o.agentSource, agentSource: o.agentSource } : {}),
    ...(o.agentProfileUrl ? { agentProfileUrl: o.agentProfileUrl } : {}),
  };
}
export type OrderSummary = ReturnType<typeof summarize>;

// ---- list -----------------------------------------------------------------------------------

export type ListOptions = { query?: string | null; limit?: number; cursor?: string | null; sort?: OrderSort | null; financialStatus?: string | null; createdMin?: Date | null; createdMax?: Date | null;
  status?: string | null; fulfillmentStatus?: string | null; imported?: boolean | null; tag?: string | null; email?: string | null; customerId?: string | null; riskLevel?: string | null;
  /** `mayReadPersonalData(credential)` of the reader. Anything but true: a filter on an email or a customer's name matches nothing (personalFilter in governance/pii.ts). */
  canReadPii?: boolean };
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 100;

const INT4_MAX = 2_147_483_647;
const encodeCursor = (number: number, sort: OrderSort) =>
  Buffer.from(JSON.stringify(sort === "date_desc" ? { n: number } : { n: number, s: sort })).toString("base64url");
function decodeCursor(cursor: string, expectedSort: OrderSort): number {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { n?: unknown; s?: unknown };
    const n = parsed?.n;
    const s = parsed?.s ?? "date_desc"; // encodeCursor leaves the default sort out
    if (s !== expectedSort) throw new Error("sort mismatch");
    if (Number.isSafeInteger(n) && (n as number) > 0 && (n as number) <= INT4_MAX) return n as number; // order numbers are int4 in Postgres
  } catch { /* falls through */ }
  throw new OrderQueryError(400, "cursor is not valid");
}

/** One word from a fixed list, or null when the query leaves it out. */
export function parseOneOf<T extends string>(value: string | null | undefined, field: string, allowed: readonly T[]): T | null {
  if (value == null || value === "") return null;
  if (!(allowed as readonly string[]).includes(value)) throw new OrderQueryError(400, `${field} must be one of ${allowed.join(", ")}`);
  return value as T;
}

/** An ISO date or date-time. A bare date means that whole day in UTC: its first instant as a lower bound, its last as an upper bound. */
export function parseWhen(value: string | null | undefined, field: string, bound: "min" | "max" = "min"): Date | null {
  if (value == null || value === "") return null;
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T${bound === "min" ? "00:00:00.000" : "23:59:59.999"}Z` : value);
  if (!/^\d{4}-\d{2}-\d{2}/.test(value) || Number.isNaN(date.getTime())) throw new OrderQueryError(400, `${field} must be an ISO date or date-time`);
  return date;
}

export function parseLimit(value: string | null | undefined): number {
  if (value == null || value === "") return DEFAULT_LIMIT;
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || n > MAX_LIMIT) throw new OrderQueryError(400, `limit must be a whole number from 1 to ${MAX_LIMIT}`);
  return n;
}

export function parseFinancialStatus(value: string | null | undefined): FinancialStatus | null {
  if (value == null || value === "") return null;
  if (!(FINANCIAL_STATUSES as readonly string[]).includes(value)) throw new OrderQueryError(400, `financial_status must be one of ${FINANCIAL_STATUSES.join(", ")}`);
  return value as FinancialStatus;
}

export function orderListFilters(q: Query, canReadPii: boolean): ListOptions {
  const imported = parseOneOf(q("imported"), "imported", IMPORTED_FILTERS);
  const rawCustomerId = q("customer_id")?.trim();
  if (rawCustomerId && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(rawCustomerId)) {
    throw new OrderQueryError(400, "customer_id must be a UUID");
  }
  return {
    canReadPii,
    sort: parseOneOf(q("sort"), "sort", ORDER_SORTS),
    financialStatus: parseFinancialStatus(q("financial_status")),
    status: parseOneOf(q("status"), "status", ORDER_STATUSES),
    fulfillmentStatus: parseOneOf(q("fulfillment_status"), "fulfillment_status", FULFILLMENT_STATUSES),
    imported: imported === null ? null : imported === "true",
    tag: q("tag"), email: q("email"), customerId: rawCustomerId ? rawCustomerId.toLowerCase() : null, query: q("query") ?? q("q"), riskLevel: parseOneOf(q("risk_level")?.toUpperCase(), "risk_level", RISK_LEVELS),
    createdMin: parseWhen(q("created_at_min"), "created_at_min"),
    createdMax: parseWhen(q("created_at_max"), "created_at_max", "max"),
  };
}

/** Sorted server-side before keyset pagination; every sort ends with order number so pages never skip or repeat rows. */
export async function listOrders(db: Queryable, orgId: string, opts: ListOptions = {}): Promise<{ orders: OrderSummary[]; nextCursor: string | null }> {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const sort: OrderSort = opts.sort ?? "date_desc";
  const where = [eq(orders.orgId, orgId)];
  const term = opts.query?.trim();
  if (term) {
    if (term.length > 256 || term.includes("\0")) throw new OrderQueryError(400, "query must be at most 256 characters and contain no NUL");
    // Fast-path exact structured identifiers so `#1001` or a UUID hits B-tree indexes directly instead of scanning
    // 257k orders + 556k order lines. Plain numbers without `#` still fall through to substring search so SKU/email/name
    // digits (e.g. "2026" or "100") retain exact substring semantics.
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(term)) {
      where.push(eq(orders.id, term.toLowerCase()));
    } else if (/^#\d{1,9}$/.test(term)) {
      const num = Number(term.slice(1));
      where.push(or(eq(orders.number, num), sql`strpos(lower(coalesce(${orders.displayName}, '#' || ${orders.number}::text)), lower(${term})) > 0`)!);
    } else {
      // strpos treats %, _ and backslashes as ordinary text. EXISTS keeps pagination at one row per order. The email and the customer's name are personal: a reader who may not
      // read them has them dropped from the search, as Admin GraphQL's search does, or the search would spell an address out a letter at a time.
      const personal = (predicate: SQL) => personalFilter(opts.canReadPii === true, predicate);
      where.push(or(
        sql`strpos(lower(coalesce(${orders.displayName}, '#' || ${orders.number}::text)), lower(${term})) > 0`,
        personal(sql`strpos(lower(${orders.email}), lower(${term})) > 0`),
        sql`strpos(${orders.id}::text, lower(${term})) > 0`,
        personal(sql`exists (select 1 from ${customers} c where c.org_id = ${orders.orgId} and c.id = ${orders.customerId}
          and c.redacted_at is null and strpos(lower(concat_ws(' ', c.first_name, c.last_name)), lower(${term})) > 0)`),
        sql`exists (select 1 from ${orderLines} l where l.org_id = ${orders.orgId} and l.order_id = ${orders.id}
          and strpos(lower(l.sku), lower(${term})) > 0)`,
        sql`exists (select 1 from unnest(${orders.tags}) tag where strpos(lower(tag), lower(${term})) > 0)`,
      )!);
    }
  }
  if (opts.financialStatus) where.push(eq(orders.financialStatus, opts.financialStatus as FinancialStatus));
  if (opts.status) where.push(eq(orders.status, opts.status as (typeof ORDER_STATUSES)[number]));
  if (opts.fulfillmentStatus) where.push(eq(orders.fulfillmentStatus, opts.fulfillmentStatus as (typeof FULFILLMENT_STATUSES)[number]));
  if (opts.imported != null) where.push(importedOrderPredicate(opts.imported));
  if (opts.riskLevel) where.push(eq(orders.riskLevel, opts.riskLevel as (typeof RISK_LEVELS)[number]));
  if (opts.tag) where.push(sql`exists (select 1 from unnest(${orders.tags}) as t(tag) where lower(t.tag) = ${opts.tag.trim().toLowerCase()})`);
  if (opts.email) where.push(personalFilter(opts.canReadPii === true, sql`lower(${orders.email}) = ${opts.email.trim().toLowerCase()}`) ?? sql`false`);
  if (opts.customerId) where.push(eq(orders.customerId, opts.customerId));
  if (opts.createdMin) where.push(gte(orders.createdAt, opts.createdMin));
  if (opts.createdMax) where.push(lte(orders.createdAt, opts.createdMax));
  // Never NULL: an order with no customer name and no email (db/0033) sorts as '', or the keyset comparison would be NULL and drop it from every page.
  const customerKey = (orgId: SQL | typeof orders.orgId, customerId: SQL | typeof orders.customerId, email: SQL | typeof orders.email) =>
    sql`coalesce((select nullif(lower(trim(concat_ws(' ', cu.first_name, cu.last_name))), '') from ${customers} cu where cu.org_id = ${orgId} and cu.id = ${customerId} and cu.redacted_at is null), lower(${email}), '')`;
  // The key is a customer's name or email: a reader who may not read them is refused, as a silent fallback to order number would misreport the order.
  if ((sort === "customer_asc" || sort === "customer_desc") && opts.canReadPii !== true) throw new OrderQueryError(400, "sort by customer needs the customer_pii scope on this key");
  const customerSortExpr = customerKey(orders.orgId, orders.customerId, orders.email);
  const cursorCustomerKey = customerKey(sql`c.org_id`, sql`c.customer_id`, sql`c.email`);
  // The total each order shows: an imported order's holds the fees its returns kept. A shop with none sorts by the stored total, as it always did.
  const shownTotals = (sort === "total_asc" || sort === "total_desc") && await keptReturnFees(db, orgId);
  const totalExpr = shownTotals ? shopifyTotalSql(orders) : orders.totalMinor;
  const cursorTotal = shownTotals ? shopifyTotalSql({ totalMinor: sql`c.total_minor`, source: sql`c.source`, shopifyHistory: sql`c.shopify_history` }) : sql`c.total_minor`;

  if (opts.cursor) {
    const after = decodeCursor(opts.cursor, sort);
    switch (sort) {
      case "date_desc":
        where.push(sql`(${orders.createdAt}, ${orders.number}) < (select c.created_at, c.number from ${orders} as c where c.org_id = ${orgId} and c.number = ${after})`);
        break;
      case "date_asc":
        where.push(sql`(${orders.createdAt}, ${orders.number}) > (select c.created_at, c.number from ${orders} as c where c.org_id = ${orgId} and c.number = ${after})`);
        break;
      case "order_desc":
        where.push(sql`${orders.number} < ${after}`);
        break;
      case "order_asc":
        where.push(sql`${orders.number} > ${after}`);
        break;
      case "total_desc":
        where.push(sql`(${totalExpr}, ${orders.number}) < (select ${cursorTotal}, c.number from ${orders} as c where c.org_id = ${orgId} and c.number = ${after})`);
        break;
      case "total_asc":
        where.push(sql`(${totalExpr}, ${orders.number}) > (select ${cursorTotal}, c.number from ${orders} as c where c.org_id = ${orgId} and c.number = ${after})`);
        break;
      case "customer_asc":
        where.push(sql`(${customerSortExpr}, ${orders.number}) > (select ${cursorCustomerKey}, c.number from ${orders} as c where c.org_id = ${orgId} and c.number = ${after})`);
        break;
      case "customer_desc":
        where.push(sql`(${customerSortExpr}, ${orders.number}) < (select ${cursorCustomerKey}, c.number from ${orders} as c where c.org_id = ${orgId} and c.number = ${after})`);
        break;
    }
  }

  const orderBy = (() => {
    switch (sort) {
      case "date_asc":
        return [asc(orders.createdAt), asc(orders.number)];
      case "order_desc":
        return [desc(orders.number)];
      case "order_asc":
        return [asc(orders.number)];
      case "total_desc":
        return [desc(totalExpr), desc(orders.number)];
      case "total_asc":
        return [asc(totalExpr), asc(orders.number)];
      case "customer_asc":
        return [asc(customerSortExpr), asc(orders.number)];
      case "customer_desc":
        return [desc(customerSortExpr), desc(orders.number)];
      case "date_desc":
      default:
        return [desc(orders.createdAt), desc(orders.number)];
    }
  })();

  const rows = await db.select().from(orders).where(and(...where)).orderBy(...orderBy).limit(limit + 1);
  const page = rows.slice(0, limit);
  const customerIds = [...new Set(page.map((o) => o.customerId).filter((id): id is string => id !== null))];
  const [counts, people] = await Promise.all([
    page.length
      ? db.select({ orderId: orderLines.orderId, n: sql<number>`count(*)::int`, items: sql<number>`coalesce(sum(${orderLines.quantity}), 0)::int` }).from(orderLines)
        .where(and(eq(orderLines.orgId, orgId), inArray(orderLines.orderId, page.map((o) => o.id)))).groupBy(orderLines.orderId)
      : Promise.resolve([]),
    customerIds.length
      ? db.select({ id: customers.id, first: customers.firstName, last: customers.lastName }).from(customers)
        .where(and(eq(customers.orgId, orgId), inArray(customers.id, customerIds)))
      : Promise.resolve([]),
  ]);
  const byOrder = new Map(counts.map((c) => [c.orderId, c]));
  const nameOf = new Map(people.map((p) => [p.id, [p.first, p.last].filter(Boolean).join(" ") || null]));
  return {
    orders: page.map((o) => ({
      ...summarize(o, byOrder.get(o.id)?.n ?? 0),
      itemCount: byOrder.get(o.id)?.items ?? 0,
      customerName: o.customerId ? nameOf.get(o.customerId) ?? null : null,
    })),
    nextCursor: rows.length > limit ? encodeCursor(page.at(-1)!.number, sort) : null,
  };
}

export type OrderPeriodSummary = {
  ordersCount: number;
  itemsOrdered: number;
  fulfilledCount: number;
  openUnfulfilledCount: number;
  returnsCount: number;
  daily: { day: string; orders: number; items: number; fulfilled: number }[];
};

/** Fast index-only count of open unfulfilled orders for the Admin sidebar badge. */
export async function countOpenUnfulfilledOrders(
  db: Queryable,
  orgId: string,
  opts: { createdMin?: Date | null; createdMax?: Date | null } = {},
): Promise<{ openUnfulfilledCount: number }> {
  const where = [
    eq(orders.orgId, orgId),
    eq(orders.status, "open"),
    eq(orders.fulfillmentStatus, "unfulfilled"),
  ];
  if (opts.createdMin) where.push(gte(orders.createdAt, opts.createdMin));
  if (opts.createdMax) where.push(lte(orders.createdAt, opts.createdMax));
  const [row] = await db
    .select({ openUnfulfilledCount: sql<number>`count(*)::int` })
    .from(orders)
    .where(and(...where));
  return { openUnfulfilledCount: row?.openUnfulfilledCount ?? 0 };
}

/** Aggregates order metrics across the entire selected period in SQL without a 100-row list cap. */
export async function summarizeOrders(
  db: Queryable,
  orgId: string,
  opts: { createdMin?: Date | null; createdMax?: Date | null } = {},
): Promise<OrderPeriodSummary> {
  const returnWhere = [eq(returns.orgId, orgId)];
  if (opts.createdMin) returnWhere.push(gte(returns.requestedAt, opts.createdMin));
  if (opts.createdMax) returnWhere.push(lte(returns.requestedAt, opts.createdMax));

  // Single-pass aggregation over scoped orders + scoped order lines computes both daily buckets and period totals.
  const [dailyRows, returnAggRows] = await Promise.all([
    db.execute(sql`
      with scoped as (
        select o.id, o.created_at, o.status, o.fulfillment_status
        from base.cm__orders o
        where o.org_id = ${orgId}
          ${opts.createdMin ? sql`and o.created_at >= ${opts.createdMin}` : sql``}
          ${opts.createdMax ? sql`and o.created_at <= ${opts.createdMax}` : sql``}
      ),
      li as (
        select l.order_id, sum(l.quantity)::int as items
        from scoped s
        join base.cm__order_lines l on l.org_id = ${orgId} and l.order_id = s.id
        group by l.order_id
      )
      select
        to_char(s.created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
        count(*)::int as orders,
        count(*) filter (where s.fulfillment_status = 'fulfilled')::int as fulfilled,
        count(*) filter (where s.status = 'open' and s.fulfillment_status = 'unfulfilled')::int as open_unfulfilled,
        coalesce(sum(li.items), 0)::int as items
      from scoped s
      left join li on li.order_id = s.id
      group by 1
      order by 1 asc
    `),
    db
      .select({ returnsCount: sql<number>`count(*)::int` })
      .from(returns)
      .where(and(...returnWhere)),
  ]);

  let ordersCount = 0;
  let itemsOrdered = 0;
  let fulfilledCount = 0;
  let openUnfulfilledCount = 0;
  const daily = (
    dailyRows.rows as Array<{ day: string; orders: number; items: number; fulfilled: number; open_unfulfilled: number }>
  ).map((r) => {
    const o = Number(r.orders);
    const items = Number(r.items);
    const fulfilled = Number(r.fulfilled);
    const openUnfulfilled = Number(r.open_unfulfilled);
    ordersCount += o;
    itemsOrdered += items;
    fulfilledCount += fulfilled;
    openUnfulfilledCount += openUnfulfilled;
    return { day: String(r.day), orders: o, items, fulfilled };
  });

  return {
    ordersCount,
    itemsOrdered,
    fulfilledCount,
    openUnfulfilledCount,
    returnsCount: returnAggRows[0]?.returnsCount ?? 0,
    daily,
  };
}

// ---- detail ---------------------------------------------------------------------------------

/** An order is named by its number (1001), its UUID, or its Shopify legacy id (ten digits or more). */
export function orderFilter(ref: string) {
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ref)) return eq(orders.id, ref.toLowerCase());
  if (/^\d{1,9}$/.test(ref)) return eq(orders.number, Number(ref));
  if (/^\d{10,18}$/.test(ref)) return eq(orders.legacyId, BigInt(ref));
  throw new OrderQueryError(400, "an order is named by its number, its id or its legacy id");
}

function orderLineImages(db: Queryable, orgId: string, orderId: string) {
  return db.selectDistinctOn([orderLines.id], { lineId: orderLines.id, url: sql<string>`${stillUrl(sql`${media}`)}` })
    .from(orderLines)
    .leftJoin(variants, and(eq(variants.orgId, orderLines.orgId), eq(variants.id, orderLines.variantId)))
    .innerJoin(products, and(eq(products.orgId, orderLines.orgId), eq(products.id, sql`coalesce(${orderLines.productId}, ${variants.productId})`)))
    .innerJoin(media, and(eq(media.orgId, products.orgId), eq(media.productId, products.id), hasStill(sql`${media}`)))
    .where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, orderId)))
    .orderBy(orderLines.id, sql`(${variants.productId} = ${products.id} and ${variants.mediaId} = ${media.id}) desc nulls last`, sql`(${media.kind} = 'image') desc`, media.position, media.legacyId);
}

export async function getOrder(db: Queryable, orgId: string, ref: string, { includeLineImages = false }: { includeLineImages?: boolean } = {}) {
  const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), orderFilter(ref)));
  if (!order) throw new OrderQueryError(404, "order not found");
  const [capacity, discounts, transactions, refundRows, refundLineRows, [customer], fulfillmentRows, fulfillmentOrderRows, edits, returnRows, purchasedRows, disputeRows, risk, imageRows, shippingLineRows] = await Promise.all([
    returnCapacity(db, orgId, order.id),
    db.select().from(orderDiscounts).where(and(eq(orderDiscounts.orgId, orgId), eq(orderDiscounts.orderId, order.id))).orderBy(asc(orderDiscounts.code)),
    db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id))).orderBy(asc(paymentTransactions.createdAt), asc(paymentTransactions.id)),
    db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order.id))).orderBy(asc(refunds.createdAt), asc(refunds.id)),
    db.select().from(refundLines).where(and(eq(refundLines.orgId, orgId), eq(refundLines.orderId, order.id))).orderBy(asc(refundLines.refundId), asc(refundLines.orderLineId)),
    order.customerId ? db.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, order.customerId))) : Promise.resolve([]),
    fulfillmentsOf(db, orgId, order.id), fulfillmentOrdersOf(db, orgId, order), editsOf(db, orgId, order.id),
    listReturns(db, orgId, { orderId: order.id, limit: 100 }),
    db.select({ lastCharacters: giftCards.lastCharacters, orderLineId: orderGiftCards.orderLineId, unit: orderGiftCards.unitIndex, giftCardId: orderGiftCards.giftCardId, amountMinor: giftCards.initialMinor, balanceMinor: giftCards.balanceMinor, status: giftCards.status })
      .from(orderGiftCards).innerJoin(giftCards, and(eq(giftCards.orgId, orderGiftCards.orgId), eq(giftCards.id, orderGiftCards.giftCardId)))
      .where(and(eq(orderGiftCards.orgId, orgId), eq(orderGiftCards.orderId, order.id))).orderBy(asc(orderGiftCards.orderLineId), asc(orderGiftCards.unitIndex)),
    db.select().from(disputes).where(and(eq(disputes.orgId, orgId), eq(disputes.orderId, order.id))).orderBy(asc(disputes.openedAt), asc(disputes.id)),
    latestAssessment(db, orgId, order.id),
    includeLineImages ? orderLineImages(db, orgId, order.id) : [],
    shippingLinesOfOrder(db, orgId, order.id),
  ]);
  const { states, free, unshipped } = capacity;
  const imageByLine = new Map(imageRows.map(({ lineId, url }) => [lineId, url]));
  const refundLinesByRefund = new Map<string, (typeof refundLineRows)>();
  for (const rl of refundLineRows) {
    const bucket = refundLinesByRefund.get(rl.refundId) ?? [];
    bucket.push(rl);
    refundLinesByRefund.set(rl.refundId, bucket);
  }
  const lines = states.map((s) => s.line);
  // What an order edit did to the price is recorded, not collected. The current total shown is the placed total plus every edit's difference, less
  // what refunds took off items and shipping (orders/edit.ts displayCurrentTotal). What is owed is the balance code's own (orders/edit-balance.ts).
  const current = displayCurrentTotal(order, edits.map((e) => ({ priceDifferenceMinor: BigInt(e.priceDifferenceMinor) })), refundRows, refundLineRows);
  const owed = await outstanding(db, order);
  type TimelineEvent = { at: string; kind: string; title: string; detail: string; /** Free text staff wrote (a decline note): hidden from an agent without customer_pii. */ note?: string | null };
  const timeline: TimelineEvent[] = [
    { at: iso(order.placedAt), kind: "order", title: `Order #${order.number} placed`, detail: `Total ${str(order.totalMinor)} ${order.currency}` },
  ];
  for (const t of transactions) {
    timeline.push({ at: iso(t.createdAt), kind: "payment", title: `Payment ${t.kind} (${t.status})`, detail: `${str(t.amountMinor)} ${t.currency} via ${t.provider}` });
  }
  for (const f of fulfillmentRows) {
    timeline.push({ at: f.created, kind: "fulfillment", title: `Fulfilment ${f.status}`, detail: f.tracking.number ? `${f.tracking.company ?? ""} ${f.tracking.number}`.trim() : `${(f.lines ?? []).reduce((s, l) => s + l.quantity, 0)} unit(s)` });
  }
  for (const r of refundRows) {
    // The reason is staff's words about the customer: its own field (`note`), which the personal-data guard hides, never inside `detail`.
    timeline.push({ at: iso(r.createdAt), kind: "refund", title: `Refund ${r.status}`, detail: `${str(r.amountMinor)} ${order.currency}`, note: r.reason ?? null });
  }
  for (const ret of returnRows) {
    timeline.push({
      at: ret.requestedAt, kind: "return",
      title: `${ret.isExchange ? "Exchange" : "Return"} ${ret.name} requested`,
      detail: `${ret.totalQuantity} item(s) returned${ret.isExchange ? ` for ${ret.exchangeLineItems.map((e) => `${e.quantity} × ${e.title}`).join(", ")}` : ""} (${ret.source === "customer_portal" ? "customer portal" : "admin"})`,
    });
    if (ret.requestApprovedAt) {
      timeline.push({
        at: ret.requestApprovedAt, kind: ret.isExchange ? "exchange" : "return",
        title: `${ret.isExchange ? "Exchange" : "Return"} ${ret.name} approved`,
        detail: ret.isExchange
          ? `Stock reserved and new fulfilment order created for ${ret.exchangeLineItems.map((e) => `${e.quantity} × ${e.title}`).join(", ")}`
          : `Approved by staff`,
      });
    }
    if (ret.status === "CANCELED") {
      timeline.push({ at: ret.updatedAt, kind: "return", title: `Return ${ret.name} canceled`, detail: "No items restocked or refunded" });
    }
    if (ret.declinedAt) {
      // The note staff wrote is free text about the customer, kept in its own field (`note`), which the personal-data guard hides.
      timeline.push({ at: ret.declinedAt, kind: "return", title: `Return ${ret.name} declined`, detail: ret.decline?.reason ?? "OTHER", note: ret.decline?.note ?? null });
    }
    for (const s of ret.settlements) {
      timeline.push({
        at: s.updatedAt, kind: s.direction === "charge" ? "exchange_payment" : "return_refund",
        title: s.direction === "charge" ? `Exchange balance ${s.status} (${s.method.replace(/_/g, " ")})` : `Return refund ${s.status}`,
        detail: `${s.amountMinor} ${s.currency} for ${ret.name}`,
      });
    }
    if (ret.closedAt) {
      timeline.push({ at: ret.closedAt, kind: "return", title: `Return ${ret.name} closed`, detail: `Completed` });
    }
  }
  timeline.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return {
    order: {
      ...summarize(order, lines.length),
      captureMethod: order.captureMethod, authorizedMinor: str(order.authorizedMinor), authorizationExpiresAt: order.authorizationExpiresAt?.toISOString() ?? null,
      legacyId: str(order.legacyId), placedAt: iso(order.placedAt), updatedAt: iso(order.updatedAt), phone: order.phone,
      stripeAmountTotalMinor: order.stripeAmountTotalMinor === null ? null : str(order.stripeAmountTotalMinor),
      shippingAddress: order.shippingAddress, billingAddress: order.billingAddress, shippingMethod: order.shippingMethod,
      note: order.note, attributes: order.attributes, tags: order.tags, cancelledAt: order.cancelledAt?.toISOString() ?? null, cancelReason: order.cancelReason, cancelRestock: order.cancelRestock,
      draftOrderId: order.draftOrderId, editedAt: order.editedAt?.toISOString() ?? null,
      currentTotalMinor: str(current), currentShippingMinor: str(sumMinor([order.shippingMinor, ...edits.map(e => BigInt(e.shippingDifferenceMinor))])), currentTaxMinor: str(sumMinor([order.taxMinor, ...edits.map(e => BigInt(e.taxDifferenceMinor))])), storeCreditMinor: str(order.storeCreditMinor), amountOwedMinor: str(owed > 0n && (order.manualPayment || order.financialStatus !== "pending") ? owed : 0n),
      amountRefundableByEditMinor: str(owed < 0n ? negateMinor(owed) : 0n),
      manualPayment: order.manualPayment,
      stripe: { checkoutSessionId: order.manualPayment ? null : order.stripeCheckoutSessionId, paymentIntentId: order.stripePaymentIntentId, chargeId: order.stripeChargeId },
      version: order.version, source: order.source ?? order.agentSource,
      ...(order.shopifyHistory ? { shopifyHistory: order.shopifyHistory } : {}),
    },
    /** The order's shipments (db/0893): one per shipment of a split order. Their prices add up to shippingMinor. */
    shippingLines: shippingLineRows.map(shippingLineView),
    lines: states.map(({ line: l, ordered, fulfilled, refunded, currentQuantity, remaining, nonFulfillableQuantity, refundableQuantity }) => {
      const lineRefundable = l.addedByEditId || l.addedByReturnId ? 0 : refundableQuantity;
      const cancellableQuantity = order.status === "cancelled"
        ? 0
        : Math.min(lineRefundable, Math.max(0, unshipped.get(l.id) ?? 0));
      const returnableQuantity = Math.min(lineRefundable, Math.max(0, free.get(l.id) ?? 0));
      return {
        id: l.id, productId: l.productId, variantId: l.variantId, productTitle: l.productTitle, variantTitle: l.variantTitle, sku: l.sku,
        ...(includeLineImages ? { imageUrl: imageByLine.get(l.id) ?? null } : {}),
        quantity: ordered, placedQuantity: l.addedByEditId || l.addedByReturnId ? 0 : l.quantity, fulfilledQuantity: fulfilled, refundedQuantity: refunded,
        currentQuantity, remainingQuantity: order.status === "cancelled" ? 0 : remaining,
        nonFulfillableQuantity: order.status === "cancelled" ? Math.max(0, ordered - fulfilled) : nonFulfillableQuantity,
        refundableQuantity: lineRefundable,
        cancellableQuantity,
        returnableQuantity,
        addedByEdit: l.addedByEditId, addedByReturn: l.addedByReturnId, unitPriceMinor: str(l.unitPriceMinor), discountMinor: str(l.discountMinor), editDiscountMinor: str(l.editDiscountMinor), taxMinor: str(l.taxMinor),
        requiresShipping: l.requiresShipping, attributes: l.attributes,
        // A bundle: the parts one unit was sold as (Shopify's line item group), each at its quantity per unit and the quantity this line stands for.
        components: l.components.map((c) => ({ ...c, totalQuantity: c.quantity * ordered })),
      };
    }),
    fence: await fenceView(db, order),
    fulfillments: fulfillmentRows, fulfillmentOrders: fulfillmentOrderRows, edits, returns: returnRows, risk: risk && assessmentView(risk), timeline,
    discounts: discounts.map((d) => ({ id: d.id, code: d.code, kind: d.kind, percentOff: d.percentOff, amountMinor: str(d.amountMinor) })),
    paymentTransactions: transactions.map((t) => ({
      id: t.id, provider: t.provider, giftCardId: t.giftCardId, kind: t.kind, status: t.status, amountMinor: str(t.amountMinor), currency: t.currency, providerCurrency: t.providerCurrency, stripeObjectId: t.stripeObjectId,
      providerEventId: t.providerEventId, created: iso(t.createdAt),
    })),
    refunds: refundRows.map((r) => ({
      id: r.id, amountMinor: str(r.amountMinor), shippingMinor: str(r.shippingMinor), taxMinor: str(r.taxMinor), reason: r.reason,
      stripeRefundId: r.stripeRefundId, providerRefundId: r.providerRefundId ?? null, giftTransactionId: r.giftTransactionId ?? null, status: r.status, created: iso(r.createdAt),
      refundLineItems: (refundLinesByRefund.get(r.id) ?? []).map((rl) => ({
        lineItemId: rl.orderLineId,
        quantity: rl.quantity,
        amountMinor: str(rl.amountMinor),
        subtotalMinor: str(rl.subtotalMinor),
        taxMinor: str(rl.taxMinor),
        restock: rl.restock,
        restockType: rl.restockType,
        locationId: rl.locationId,
      })),
    })),
    /** Gift cards this order bought (gift card products). Every reader gets the last four characters of the code, as Shopify's admin shows; the whole code goes only to the buyer, on the thank-you page and in the confirmation email. */
    purchasedGiftCards: purchasedRows.map((g) => ({ giftCardId: g.giftCardId, orderLineId: g.orderLineId, unit: g.unit, lastCharacters: g.lastCharacters, amountMinor: str(g.amountMinor), balanceMinor: str(g.balanceMinor), status: g.status })),
    disputes: disputeRows.map((x) => ({ id: x.id, stripeDisputeId: x.stripeDisputeId, kind: x.kind, amountMinor: str(x.amountMinor), currency: x.currency, reason: x.reason, status: x.status, outcome: x.outcome, evidenceDueBy: x.evidenceDueBy?.toISOString() ?? null, opened: x.openedAt.toISOString(), closed: x.closedAt?.toISOString() ?? null })),
    customer: customer && {
      id: customer.id, legacyId: str(customer.legacyId), email: customer.email, firstName: customer.firstName, lastName: customer.lastName,
      phone: customer.phone, acceptsMarketing: customer.acceptsMarketing, created: iso(customer.createdAt),
    },
  };
}
export type OrderDetail = Awaited<ReturnType<typeof getOrder>>;
