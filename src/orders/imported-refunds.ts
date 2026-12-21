import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { orders } from "../db/schema.ts";
import { multiplyMinor, positiveMinor, shareMinor, subtractMinor, sumMinor, sumMinorSql } from "../money/money.ts";
import type { OrderRow } from "./common.ts";
import type { OrderLineRow } from "./state.ts";

/**
 * What an imported order's refunds gave back beyond what they paid. A source refund can keep a fee (a restocking or label fee): it returns its
 * lines, their tax and the freight as stated, and pays less. The refund rows hold what it paid (cm__refunds, cm__refund_lines: the cash the
 * reports read); the importer keeps the rest in the order's history (src/importer/writes.ts), and the readers that ask what is left to give
 * back (the refund preview, refunds/create) add it, so a fee never makes returned tax or freight refundable again (Codex IMPREV5 #1).
 * A native order has none.
 */

/** The key in cm__orders.shopify_history. */
export const STATED_REFUNDS = "statedBeyondPaid";

/** One refund, keyed in the history by its stripe_refund_id: freight and all tax beyond what it paid, and each refund line's tax by order line id. */
export type StatedBeyondPaid = { shipping: bigint; tax: bigint; lines: Record<string, bigint> };

/** The refunds of an order's history that stated more than they paid, by stripe_refund_id. */
export function statedBeyondPaid(history: unknown): Map<string, StatedBeyondPaid> {
  const all = (history as Record<string, unknown> | null)?.[STATED_REFUNDS];
  if (!all || typeof all !== "object") return new Map();
  const whole = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x > 0 ? BigInt(x) : 0n;
  return new Map(Object.entries(all as Record<string, { shipping?: unknown; tax?: unknown; lines?: Record<string, unknown> }>).map(([id, r]) => [id, {
    shipping: whole(r.shipping), tax: whole(r.tax), lines: Object.fromEntries(Object.entries(r.lines ?? {}).map(([line, t]) => [line, whole(t)])),
  }]));
}

/**
 * The key in cm__orders.shopify_history of what an imported order's returns kept as fees (a restocking or return shipping fee; src/importer/writes.ts
 * keptReturnFees). Shopify counts them in the order's totalPriceSet and currentTotalPriceSet; the stored total is the order as placed, so that the
 * order's figures add up, and the readers that show Shopify's totals add the fees back.
 */
export const RETAINED_RETURN_FEES = "retainedReturnFeesMinor";

/** Shopify's current total less the total explained by the imported edits and attributed refunds. */
export const CURRENT_TOTAL_DELTA = "currentTotalDeltaMinor";

export function currentTotalDelta(order: Pick<OrderRow, "source" | "shopifyHistory">): bigint {
  const delta = order.shopifyHistory?.[CURRENT_TOTAL_DELTA];
  return order.source === "shopify" && typeof delta === "number" && Number.isSafeInteger(delta) ? BigInt(delta) : 0n;
}

/** What an imported order's returns kept as fees; 0 for a native order. */
export function retainedReturnFees(order: { source: string | null; shopifyHistory: unknown }): bigint {
  if (order.source === null) return 0n;
  const fees = (order.shopifyHistory as Record<string, unknown> | null)?.[RETAINED_RETURN_FEES];
  return typeof fees === "number" && Number.isSafeInteger(fees) && fees > 0 ? BigInt(fees) : 0n;
}

/**
 * The order's total as Shopify states it: the stored total (the order as placed) and what its returns kept as fees. Every reader and event that
 * shows an order's total shows this one, so a webhook body, a raw outbox payload and the order read agree (Codex IS1REV1 P2-2). A native order's
 * is its stored total.
 */
export const shopifyTotalMinor = (order: { totalMinor: bigint; source: string | null; shopifyHistory: unknown }): bigint =>
  sumMinor([order.totalMinor, retainedReturnFees(order)]);

/** shopifyTotalMinor in SQL, over cm__orders or an alias of it: what sorting and paging by total compare (Codex IS1REV2 P2). */
export function shopifyTotalSql(row: { totalMinor: SQLWrapper; source: SQLWrapper; shopifyHistory: SQLWrapper }): SQL {
  const fee = sql`(${row.shopifyHistory} -> '${sql.raw(RETAINED_RETURN_FEES)}')`;
  return sumMinorSql([row.totalMinor, sql`case when ${row.source} is not null and jsonb_typeof(${fee}) = 'number'
    and ${fee}::numeric between 1 and ${sql.raw(String(Number.MAX_SAFE_INTEGER))} and ${fee}::numeric = trunc(${fee}::numeric) then ${fee}::numeric::bigint else 0 end`]);
}

/**
 * Whether one of the shop's imported orders recorded a kept fee. Only then does sorting by total need shopifyTotalSql: every other shop sorts by
 * the stored total with the SQL it always sent. Imported orders have a source_id, so cm__orders_source_ux answers this without reading native rows.
 */
export async function keptReturnFees(db: Queryable, orgId: string): Promise<boolean> {
  const found = await db.select({ one: sql`1` }).from(orders)
    .where(and(eq(orders.orgId, orgId), isNotNull(orders.source), isNotNull(orders.sourceId), sql`${orders.shopifyHistory} -> '${sql.raw(RETAINED_RETURN_FEES)}' is not null`))
    .limit(1);
  return found.length > 0;
}

/** What of an order line its prices as Shopify shows them are read from. */
type PricedLine = Pick<OrderLineRow, "quantity" | "unitPriceMinor" | "discountMinor" | "taxMinor">;
export const shownTaxesIncluded = (o: Pick<OrderRow, "source" | "taxesIncluded" | "attributes">) =>
  o.source === null ? o.taxesIncluded : o.source === "shopify" && o.attributes.some((a) => a.key === "taxes_included" && a.value === "true");

export const pricesHoldTax = (o: Parameters<typeof shownTaxesIncluded>[0]) => o.taxesIncluded && shownTaxesIncluded(o);

export function shopperPrices(o: OrderRow) {
  const included = pricesHoldTax(o);
  const shippingTax = o.shippingTaxMinor ?? 0n;
  return {
    taxesIncluded: shownTaxesIncluded(o),
    subtotalMinor: included ? sumMinor([o.subtotalMinor, subtractMinor(o.taxMinor, shippingTax)]) : o.subtotalMinor,
    shippingMinor: included ? sumMinor([o.shippingMinor, shippingTax]) : o.shippingMinor,
  };
}

/** An imported order its source called tax-included, stored as listed (a tip; src/importer/writes.ts orderMoney): its prices hold their tax as listed. */
export const listedWithTax = (o: { source: string | null; taxesIncluded: boolean; shopifyHistory: unknown }) =>
  o.source !== null && !o.taxesIncluded && (o.shopifyHistory as { taxesIncluded?: unknown } | null)?.taxesIncluded === true;
/**
 * A line's unit price and discount as Shopify shows them, on the order webhook and Admin GraphQL. With the tax inside, the unit is (stored unit x
 * quantity + tax) / quantity, rounded down. The importer stores a line whose price without tax is not whole minor units a unit as two rows
 * (src/importer/writes.ts orderMoney), each row's unit plus its tax a unit Shopify's price, so the division is exact and each row shows Shopify's
 * price; the remainder kept here only guards a stored line that does not divide.
 */
export function linePrice(o: OrderRow, l: PricedLine) {
  if (!pricesHoldTax(o) || l.quantity <= 0) return { unitMinor: l.unitPriceMinor, discountMinor: l.discountMinor };
  const quantity = BigInt(l.quantity);
  const withTax = sumMinor([multiplyMinor(l.unitPriceMinor, quantity), l.taxMinor]);
  const unitMinor = shareMinor(withTax, 1n, quantity);
  return { unitMinor, discountMinor: positiveMinor(subtractMinor(l.discountMinor, subtractMinor(withTax, multiplyMinor(unitMinor, quantity)))) };
}
/**
 * The key in cm__orders.shopify_history that says the import stored each line's own discount (src/importer/writes.ts orderMoney): the source's
 * line discounts made up the order's whole discount. Otherwise the stored line discounts are the order's discount spread over the lines, a shipping
 * discount's too, and no line's own; an order imported before the key was kept says nothing either.
 */
export const OWN_LINE_DISCOUNTS = "lineDiscountsOwn";
/** Whether an imported order's lines hold their own discounts (OWN_LINE_DISCOUNTS). */
export const ownLineDiscounts = (o: Pick<OrderRow, "shopifyHistory">) => (o.shopifyHistory as Record<string, unknown> | null)?.[OWN_LINE_DISCOUNTS] === true;

/** The key in cm__orders.shopify_history of the subtotal the source stated, kept only when it passed statedSubtotalOf (src/importer/writes.ts). */
export const STATED_SUBTOTAL = "subtotalMinor";

/** Shopify's subtotal as an imported order's source stated it and its import kept (statedSubtotalOf), or null: a native order, or none kept. */
export function statedSubtotal(o: Pick<OrderRow, "source" | "shopifyHistory">): bigint | null {
  const stated = (o.shopifyHistory as Record<string, unknown> | null)?.[STATED_SUBTOTAL];
  return o.source !== null && typeof stated === "number" && Number.isSafeInteger(stated) && stated >= 0 ? BigInt(stated) : null;
}

/** A whole, non-negative amount of minor units: a bigint from an import, a number from the history JSON, else null. */
const whole = (x: unknown) => (typeof x === "bigint" && x >= 0n ? x : typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? BigInt(x) : null);

/** The prior export spread the entire discount over the lines, including freight. */
export function spreadLineDiscount(order: OrderRow, line: OrderLineRow): bigint {
  const items = order.shopifyHistory?.lineItems;
  if (!Array.isArray(items) || line.shopifyLinePosition === null) return line.discountMinor;
  const source = items[line.shopifyLinePosition];
  const spread = whole(source?.discountMinor);
  const units = whole(source?.quantity);
  return spread === null || !units ? line.discountMinor : shareMinor(spread, BigInt(line.quantity), units);
}

/** Shopify can mark a partially shipped order complete when it refunded the remaining units. */
export function shopifyFulfillment(order: Pick<OrderRow, "source" | "shopifyHistory" | "fulfillmentStatus">) {
  return order.source === "shopify" && order.fulfillmentStatus === "partial" && order.shopifyHistory?.fulfillmentStatus === "FULFILLED"
    ? "fulfilled" : order.fulfillmentStatus;
}

/** Shopify includes the freight discount in both its original shipping price and its total discounts. */
export const SHIPPING_DISCOUNT = "shippingDiscountMinor";

export function shippingDiscount(order: Pick<OrderRow, "source" | "shopifyHistory">): bigint {
  return order.source === "shopify" ? whole(order.shopifyHistory?.[SHIPPING_DISCOUNT]) ?? 0n : 0n;
}

export function shopifyCharges(order: OrderRow) {
  const shippingDiscountMinor = shippingDiscount(order);
  const shippingTax = pricesHoldTax(order) ? order.shippingTaxMinor ?? 0n : 0n;
  return {
    shippingDiscountMinor,
    shippingMinor: sumMinor([order.shippingMinor, shippingTax, shippingDiscountMinor]),
    discountMinor: sumMinor([order.discountMinor, shippingDiscountMinor]),
  };
}

/** Verified shop-currency FX differences keyed by stripe_refund_id. The ledger stays capped at capture. */
export const REFUND_EXCESS = "refundExcessMinor";

export function refundExcess(order: Pick<OrderRow, "source" | "shopifyHistory">, id?: string | null): bigint {
  const entries = order.shopifyHistory?.[REFUND_EXCESS];
  if (order.source !== "shopify" || !entries || typeof entries !== "object" || Array.isArray(entries)) return 0n;
  if (id !== undefined) return id === null ? 0n : whole((entries as Record<string, unknown>)[id]) ?? 0n;
  return sumMinor(Object.values(entries).map((value) => whole(value) ?? 0n));
}

export function shopifyTransactionAmount(order: OrderRow, tx: { kind: string; amountMinor: bigint; stripeObjectId: string | null }): bigint {
  return tx.kind === "refund" ? sumMinor([tx.amountMinor, refundExcess(order, tx.stripeObjectId)]) : tx.amountMinor;
}

/**
 * What of an order's discount came off its shipping, as its shipping lines say, or null when they do not. They say only when the order has
 * shipping lines and every one states its price after discounts (a bulk file's discountedPriceSet, or its discountAllocations, where an empty list
 * is none). Shopify's figures add up either way: the shipping before its discount with that discount counted in the order's discount, or the
 * shipping after it with the discount left out. A shipping that is neither says nothing.
 */
export function discountOffShipping(lines: unknown, shown: { shippingMinor: bigint; discountMinor: bigint }): bigint | null {
  if (!Array.isArray(lines) || !lines.length) return null;
  const read = lines.map((l: { priceMinor?: unknown; discountedPriceMinor?: unknown } | null) => ({ price: whole(l?.priceMinor), after: whole(l?.discountedPriceMinor) }));
  if (read.some((l) => l.price === null || l.after === null)) return null;
  const price = sumMinor(read.map((l) => l.price!));
  const after = sumMinor(read.map((l) => l.after!));
  const off = subtractMinor(price, after);
  if (off === 0n) return 0n;
  if (off < 0n) return null;
  if (shown.shippingMinor === price) return off <= shown.discountMinor ? off : null;
  return shown.shippingMinor === after ? 0n : null;
}

/**
 * The one test of whether an imported order's shipping discount is known (IMPSUB4), as the line items' own discount it leaves: the order's
 * discount less what of it came off the shipping, or null when that is not known. The readers show m1/v1's subtotals for an order it is null for
 * (orders/edit.ts importedSubtotals). It is known when
 * - the order is native, has no discount, or the importer separated a verified shipping discount;
 * - its source stated a subtotal its import kept (statedSubtotalOf): the line items' discount is the lines as shown less it;
 * - or its shipping lines say it (discountOffShipping).
 * Nothing else makes it known: no shipping lines, empty or missing, or a line that does not state its price after discounts (a CSV export's never
 * does), whatever the shipping and the discount are.
 */
export function lineItemsDiscount(o: Pick<OrderRow, "source" | "shopifyHistory">, shown: { subtotalMinor: bigint; shippingMinor: bigint; discountMinor: bigint }): bigint | null {
  if (o.source === null || shown.discountMinor === 0n) return shown.discountMinor;
  const separated = shippingDiscount(o);
  if (separated > 0n) return subtractMinor(shown.discountMinor, separated);
  const stated = statedSubtotal(o);
  if (stated !== null) return subtractMinor(shown.subtotalMinor, stated);
  const off = discountOffShipping((o.shopifyHistory as { shippingLines?: unknown } | null)?.shippingLines, shown);
  return off === null ? null : subtractMinor(shown.discountMinor, off);
}

/** An order as its source states it, before the import stores it: what statedSubtotalOf checks a stated subtotal against. */
type SourceFigures = {
  subtotalMinor?: bigint; discountMinor?: bigint; shippingMinor?: bigint; taxMinor?: bigint; taxesIncluded?: boolean; linesHoldWholeDiscount?: boolean;
  lineItems: readonly { priceMinor: bigint; quantity: number; discountMinor?: bigint }[];
  shippingLines?: readonly { priceMinor: bigint; discountedPriceMinor?: bigint }[];
};

/**
 * The subtotal a source states (a CSV export's Subtotal, a bulk file's subtotalPriceSet, the import API's subtotalMinor: Shopify's line items
 * after their own discounts, before shipping and tax), kept only when the order's other figures constrain it to that, else null. It tells how much
 * of the order's discount was the line items' (the lines as listed less it), and so how much was the shipping's. It is kept when
 * - the line items' discount it implies is at most the order's discount and at least what the lines state as their own, and equal to that when
 *   every line states its own (a file with a line discount column, a bulk file's discountAllocations). Archway's own export states no line's own
 *   discount: its lines hold the order's whole discount (linesHoldWholeDiscount);
 * - it agrees with the shipping lines: with what they say when every one states its price after discounts (discountOffShipping), and with what the
 *   lines that state one took off;
 * - and the subtotal, the shipping charged (as stated, or less the shipping discount) and the tax add up to the order's total (`placed`, without
 *   the fees its returns kept). The tax is on top, or none when the prices hold it; only the term an explicit taxesIncluded names counts.
 */
export function statedSubtotalOf(o: SourceFigures, placed: bigint): bigint | null {
  const subtotal = o.subtotalMinor;
  if (subtotal === undefined) return null;
  const lineDiscount = subtractMinor(sumMinor(o.lineItems.map((l) => multiplyMinor(l.priceMinor, BigInt(l.quantity)))), subtotal);
  const stated = o.linesHoldWholeDiscount === true ? [] : o.lineItems.map((l) => l.discountMinor);
  const own = sumMinor(stated.map((d) => d ?? 0n));
  const discount = o.discountMinor ?? sumMinor(o.lineItems.map((l) => l.discountMinor ?? 0n));
  if (lineDiscount < own || lineDiscount > discount) return null;
  if (stated.length && stated.every((d) => d !== undefined) && lineDiscount !== own) return null;
  const offShipping = subtractMinor(discount, lineDiscount);
  const shipping = o.shippingMinor ?? 0n;
  const lines = o.shippingLines ?? [];
  const said = discountOffShipping(lines, { shippingMinor: shipping, discountMinor: discount });
  if (said !== null && said !== offShipping) return null;
  const statedOff = sumMinor(lines.map((l) => (l.discountedPriceMinor === undefined ? 0n : subtractMinor(l.priceMinor, l.discountedPriceMinor))));
  if (said === null && statedOff > offShipping) return null;
  const charged = [shipping, subtractMinor(shipping, offShipping)].filter((c) => c >= 0n);
  const taxes = o.taxesIncluded === true ? [0n] : o.taxesIncluded === false ? [o.taxMinor ?? 0n] : [0n, o.taxMinor ?? 0n];
  return charged.some((c) => taxes.some((tax) => sumMinor([subtotal, c, tax]) === placed)) ? subtotal : null;
}

/**
 * The order's line, discount and shipping totals as Shopify shows them (see linePrice; the shipping holds its stated tax). `lineDiscountMinor` is
 * the line items' own discount when it is known (lineItemsDiscount), else null.
 */
export function orderPrices(o: OrderRow, orderLines: readonly PricedLine[]) {
  const charges = shopifyCharges(o);
  const withLineDiscount = (shown: typeof charges & { subtotalMinor: bigint; taxMinor: bigint }) => ({
    ...shown,
    lineDiscountMinor: lineItemsDiscount(o, shown),
  });
  if (!pricesHoldTax(o)) return withLineDiscount({ ...charges, subtotalMinor: o.subtotalMinor, taxMinor: o.taxMinor });
  if (o.source === null) return withLineDiscount({ ...charges, subtotalMinor: shopperPrices(o).subtotalMinor, taxMinor: 0n });
  const lines = orderLines.map((line) => ({ line, ...linePrice(o, line) }));
  return withLineDiscount({
    ...charges,
    subtotalMinor: sumMinor(lines.map((l) => multiplyMinor(l.unitMinor, BigInt(l.line.quantity)))),
    discountMinor: subtractMinor(charges.discountMinor, ...lines.map((l) => subtractMinor(l.line.discountMinor, l.discountMinor))),
    taxMinor: 0n,
  });
}
