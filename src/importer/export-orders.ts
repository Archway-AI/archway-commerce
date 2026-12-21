import { CURRENT_TOTAL_DELTA, SHIPPING_DISCOUNT, REFUND_EXCESS, refundExcess, shippingDiscount, shopifyFulfillment, OWN_LINE_DISCOUNTS, RETAINED_RETURN_FEES, STATED_REFUNDS } from "../orders/imported-refunds.ts";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { orderLines, orders } from "../db/schema.ts";
import { minorAsNumber, multiplyMinor, shareMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { canonicalJson } from "../governance/canonical.ts";
import { getOrder, listOrders } from "../orders/queries.ts";
import type { MailingAddress } from "../orders/address.ts";
import type { ListOptions, OrderDetail } from "../orders/queries.ts";
import type { CsvRow } from "./csv.ts";
import { decimalOf } from "./read.ts";

const ADDRESS_COLUMNS = ["Name", "Street", "Address1", "Address2", "Company", "City", "Zip", "Province", "Province Name", "Country", "Phone"];
const TAX_COLUMNS = Array.from({ length: 5 }, (_, i) => [`Tax ${i + 1} Name`, `Tax ${i + 1} Value`]).flat();

// Shopify's export puts additional line items in following rows, with order-wide fields on the first row.
// https://help.shopify.com/en/manual/fulfillment/managing-orders/exporting-orders
export const ORDER_HEADERS = [
  "Name", "Email", "Financial Status", "Paid at", "Fulfillment Status", "Fulfilled at", "Accepts Marketing", "Currency", "Subtotal", "Shipping", "Taxes", "Total",
  "Discount Code", "Discount Amount", "Shipping Method", "Created at", "Lineitem quantity", "Lineitem name", "Lineitem price", "Lineitem compare-at price", "Lineitem SKU",
  "Lineitem requires shipping", "Lineitem taxable", "Lineitem fulfillment status", ...ADDRESS_COLUMNS.map((h) => `Billing ${h}`), ...ADDRESS_COLUMNS.map((h) => `Shipping ${h}`),
  "Notes", "Note Attributes", "Canceled at", "Payment Method", "Payment Reference", "Refunded Amount", "Vendor", "Outstanding Balance", "Employee", "Location", "Device ID", "Id", "Tags",
  "Risk Level", "Source", "Lineitem discount", ...TAX_COLUMNS, "Phone", "Payment ID", "Payment References", "Payment terms", "Next payment due at", "Checkout fees", "Archway History",
  // Archway's own: the line's stored gift card flag (true, false, or empty where the source did not say; db/0733). Optional on import.
  "Lineitem gift card",
];

type DetailLine = OrderDetail["lines"][number];
/** A line as the file gives it: one stored row, or a Shopify line stored as two rows (src/importer/writes.ts orderMoney) put back together. */
type FileLine = { line: DetailLine; ids: string[]; position: number | null; quantity: number; priceMinor: bigint; discountMinor: bigint; taxMinor: bigint; fulfilled: number; gift: boolean | null };

/**
 * The order's lines for the file. An order whose tax the importer took out of its prices (cm__orders.taxes_included) is given as Shopify gave it,
 * so importing the file again stores the same rows: one line per Shopify line, its unit price with the tax inside ((unit x quantity + tax) /
 * quantity summed over its rows), and its discount less the rounding remainder that division leaves. Any other order gives each row as stored.
 */
function fileLines(lines: DetailLine[], meta: Map<string, { position: number | null; gift: boolean | null }>, taxOut: boolean): FileLine[] {
  const groups: DetailLine[][] = [];
  for (const line of lines) {
    const position = meta.get(line.id)?.position ?? null;
    // A Shopify line stored as rows at one price (its cancelled units apart, src/importer/writes.ts) is one line again too.
    const same = position !== null ? groups.find((g) => meta.get(g[0].id)?.position === position && (taxOut || g[0].unitPriceMinor === line.unitPriceMinor)) : undefined;
    if (same) same.push(line); else groups.push([line]);
  }
  return groups.map((rows) => {
    const quantity = rows.reduce((n, l) => n + l.quantity, 0);
    const discount = sumMinor(rows.map((l) => BigInt(l.discountMinor)));
    const tax = sumMinor(rows.map((l) => BigInt(l.taxMinor)));
    const first = meta.get(rows[0].id);
    const base = { line: rows[0], ids: rows.map((l) => l.id), position: first?.position ?? null, quantity, taxMinor: tax, fulfilled: rows.reduce((n, l) => n + l.fulfilledQuantity, 0), gift: first?.gift ?? null };
    if (!taxOut || quantity === 0) return { ...base, priceMinor: BigInt(rows[0].unitPriceMinor), discountMinor: discount };
    const withTax = sumMinor([...rows.map((l) => multiplyMinor(BigInt(l.unitPriceMinor), BigInt(l.quantity))), tax]);
    const price = shareMinor(withTax, 1n, BigInt(quantity));
    return { ...base, priceMinor: price, discountMinor: subtractMinor(discount, subtractMinor(withTax, multiplyMinor(price, BigInt(quantity)))) };
  });
}

function addressCells(a: MailingAddress | null): CsvRow {
  if (!a) return ADDRESS_COLUMNS.map(() => "");
  return [a.name, a.address1, a.address1, a.address2, a.company, a.city, a.zip, a.provinceCode, a.province, a.countryCode, a.phone];
}

function addressInput(a: MailingAddress | null) {
  if (!a?.address1 || !a.countryCode || !/^[A-Za-z]{2}$/.test(a.countryCode)) return undefined;
  return { address1: a.address1, address2: a.address2 ?? undefined, city: a.city ?? undefined, company: a.company ?? undefined, countryCode: a.countryCode, firstName: a.firstName ?? undefined,
    lastName: a.lastName ?? undefined, phone: a.phone ?? undefined, provinceCode: a.provinceCode ?? undefined, zip: a.zip ?? undefined };
}

function orderHistory(detail: OrderDetail, sourceIdentifier: string, name: string, original: Record<string, unknown> | null, tags: string[], financialStatus: string, fulfillmentStatus: string,
  lines: FileLine[], shippingMinor: bigint, discountMinor: bigint, taxOut: boolean, listed: boolean) {
  const { order, discounts, fulfillments, paymentTransactions, refunds } = detail;
  const lineIndex = new Map(lines.flatMap((x, i) => x.ids.map((id) => [id, i] as const)));
  const originalLines = Array.isArray(original?.lineItems) ? original.lineItems : [];
  const shippingTitle = (order.shippingMethod as { title?: string } | null)?.title;
  const taxMinor = Number(order.totals.taxMinor);
  const taxLines = Array.isArray(original?.taxLines) && original.taxLines.length
    ? original.taxLines as { title: string; amountMinor: number }[]
    : taxMinor ? [{ title: "Tax", rate: null, amountMinor: taxMinor }] : [];
  return {
    // The source's history, without what the importer worked out from it (src/orders/imported-refunds.ts): the importing shop works it out again from
    // the same refunds, and an import names no such field (Codex IMPREV6 #2).
    ...Object.fromEntries(Object.entries(original ?? {}).filter(([key]) => ![STATED_REFUNDS, RETAINED_RETURN_FEES, OWN_LINE_DISCOUNTS, CURRENT_TOTAL_DELTA, SHIPPING_DISCOUNT, REFUND_EXCESS].includes(key))),
    sourceIdentifier, name, number: order.number, email: order.email || null, phone: order.phone, currency: order.currency, processedAt: order.placedAt,
    financialStatus, fulfillmentStatus: fulfillmentStatus.toUpperCase(), cancelledAt: order.cancelledAt,
    closedAt: original?.closedAt ?? (order.status === "closed" ? order.updatedAt : null), note: order.note, tags,
    // A tax-included order stored as listed (its prices hold the tax; src/importer/writes.ts orderMoney listedWithTax) says so, so its import takes no tax out.
    ...(taxOut ? { taxesIncluded: true } : listed ? { taxesIncluded: true, pricesHoldTax: true } : {}),
    // Mark stored allocations so older files that spread freight across lines remain readable.
    linesHoldWholeDiscount: true,
    lineItems: lines.map((x, i) => ({ ...originalLines[x.position ?? i], title: x.line.productTitle, variantTitle: x.line.variantTitle, sku: x.line.sku, quantity: x.quantity,
      priceMinor: minorAsNumber(x.priceMinor), discountMinor: minorAsNumber(x.discountMinor), taxMinor: minorAsNumber(x.taxMinor), requiresShipping: x.line.requiresShipping,
      ...(x.gift === null ? {} : { isGiftCard: x.gift }) })),
    refunds: original?.refunds ?? refunds.filter((r) => r.status === "succeeded").map((r) => ({ sourceId: r.stripeRefundId?.replace(/^shopify:refund:/, "") || r.id, amountMinor: Number(r.amountMinor), note: r.reason, createdAt: r.created })),
    fulfillments: original?.fulfillments ?? fulfillments.map((f) => ({ sourceId: f.providerRef || f.id, status: f.status, trackingCompany: f.tracking.company, trackingNumber: f.tracking.number, trackingUrl: f.tracking.url, createdAt: f.created,
      lineItems: (f.lines ?? []).flatMap((l) => { const index = lineIndex.get(l.orderLineId); return index === undefined ? [] : [{ lineIndex: index, quantity: l.quantity }]; }) })),
    transactions: original?.transactions ?? paymentTransactions.filter((t) => t.kind !== "dispute").map((t) => ({
      sourceId: t.id, kind: t.kind.toUpperCase(), gateway: t.provider, status: t.status === "succeeded" ? "SUCCESS" : t.status === "failed" ? "FAILURE" : "PENDING",
      amountMinor: Number(t.amountMinor), currency: t.currency, processedAt: t.created, paymentId: t.stripeObjectId,
    })),
    outstandingMinor: typeof original?.outstandingMinor === "number" ? original.outstandingMinor : Number(order.amountOwedMinor),
    shippingMinor: minorAsNumber(shippingMinor), taxMinor, taxLines, discountMinor: minorAsNumber(discountMinor), totalMinor: Number(order.totals.totalMinor),
    shippingTitle, shippingLines: original?.shippingLines ?? (shippingTitle ? [{ title: shippingTitle, priceMinor: minorAsNumber(shippingMinor) }] : []),
    discountCodes: discounts.map((d) => d.code),
    shippingAddress: addressInput(order.shippingAddress), billingAddress: addressInput(order.billingAddress),
  };
}

export async function* orderRows(db: Db, orgId: string, options: ListOptions): AsyncGenerator<CsvRow> {
  let cursor: string | null = null;
  do {
    const page = await listOrders(db, orgId, { ...options, cursor, limit: 100 });
    for (const summary of page.orders) {
      const [[saved], detail] = await Promise.all([
        db.select({ source: orders.source, sourceId: orders.sourceId, history: orders.shopifyHistory, taxOut: orders.taxesIncluded, shippingTax: orders.shippingTaxMinor,
          attributes: orders.attributes })
          .from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, summary.id))),
        getOrder(db, orgId, summary.id),
      ]);
      const meta = new Map((await db.select({ id: orderLines.id, position: orderLines.shopifyLinePosition, gift: orderLines.isGiftCard }).from(orderLines)
        .where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, summary.id)))).map((r) => [r.id, r]));
      // An order whose tax was taken out of its prices is given with the tax inside them, as Shopify gave it (fileLines), and its shipping with its tax.
      const taxOut = saved.taxOut && saved.source !== null;
      // Only a convention the source stated: one the importer inferred (a plain CSV) is inferred again from the same figures (Codex IMPREV4 #2).
      const listed = !saved.taxOut && saved.source !== null && (saved.history as { taxesIncluded?: unknown } | null)?.taxesIncluded === true
        && (saved.attributes ?? []).some((a) => a.key === "taxes_included" && a.value === "true");
      const exported = fileLines(detail.lines, meta, taxOut);
      const imported = { source: saved.source, shopifyHistory: saved.history };
      const offShipping = shippingDiscount(imported);
      const shippingShown = sumMinor([BigInt(detail.order.totals.shippingMinor), taxOut ? saved.shippingTax ?? 0n : 0n, offShipping]);
      const discountShown = sumMinor([BigInt(detail.order.totals.discountMinor), offShipping]);
      const refundedShown = sumMinor([BigInt(detail.order.totals.refundedMinor), refundExcess(imported)]);
      const goods = taxOut ? sumMinor(exported.map((x) => multiplyMinor(x.priceMinor, BigInt(x.quantity)))) : BigInt(detail.order.totals.subtotalMinor);
      const { order, lines, discounts, fulfillments, paymentTransactions, customer } = detail;
      const amount = (value: string | null) => decimalOf(value, order.currency);
      const name = order.attributes.find((a) => a.key === "shopify_order_name")?.value || `#${order.number}`;
      const tags = order.tags.length ? order.tags : order.attributes.find((a) => a.key === "shopify_tags")?.value.split(", ") ?? [];
      const paid = paymentTransactions.find((t) => (t.kind === "sale" || t.kind === "capture") && t.status === "succeeded");
      const originalTransactions = Array.isArray(saved.history?.transactions) ? saved.history.transactions as { gateway?: string; paymentId?: string }[] : [];
      const providerIds = [...new Set(originalTransactions.length ? originalTransactions.flatMap((t) => t.paymentId ? [t.paymentId] : []) : paymentTransactions.map((t) => t.stripeObjectId))].join(" + ");
      const gateways = [...new Set(originalTransactions.length ? originalTransactions.flatMap((t) => t.gateway ? [t.gateway] : []) : paymentTransactions.map((t) => t.provider))].join(" + ");
      const shipping = (order.shippingMethod as { title?: string } | null)?.title;
      const sourceIdentifier = saved.sourceId ?? order.legacyId;
      const originalFinancialStatus = saved.history?.financialStatus;
      const financialStatus = originalFinancialStatus === "EXPIRED" || originalFinancialStatus === "PARTIALLY_PAID"
        ? originalFinancialStatus : order.financialStatus.toUpperCase();
      const fulfillmentStatus = shopifyFulfillment({ ...imported, fulfillmentStatus: order.fulfillmentStatus });
      const history = orderHistory(detail, sourceIdentifier, name, saved.history, tags, financialStatus, fulfillmentStatus, exported, shippingShown, discountShown, taxOut, listed);
      const main: CsvRow = [name, order.email, financialStatus.toLowerCase(), paid?.created, fulfillmentStatus,
        fulfillmentStatus === "fulfilled" ? fulfillments.findLast((f) => f.status === "success")?.created : "", customer?.acceptsMarketing ? "yes" : "no", order.currency,
        amount(subtractMinor(goods, BigInt(order.totals.discountMinor)).toString()), amount(shippingShown.toString()), amount(order.totals.taxMinor), amount(order.totals.totalMinor),
        discounts.map((d) => d.code).join(", "), amount(discountShown.toString()), shipping, order.placedAt];
      const extra: CsvRow = [...addressCells(order.billingAddress), ...addressCells(order.shippingAddress), order.note,
        order.attributes.filter((a) => !["shopify_order_name", "shopify_tags", "taxes_included"].includes(a.key)).map((a) => `${a.key}: ${a.value}`).join("\n"), order.cancelledAt,
        gateways, providerIds, amount(refundedShown.toString()), "", amount(String(history.outstandingMinor)), "", "", "", sourceIdentifier, tags.join(", "), "", saved.source ?? (order.draftOrderId ? "draft order" : "web")];
      const taxes = TAX_COLUMNS.map((_, i) => {
        const tax = history.taxLines[Math.floor(i / 2)];
        if (!tax) return "";
        return i % 2 ? amount(String(tax.amountMinor)) : tax.title;
      });
      const atLeastOne = exported.length ? exported : [null];
      for (const [i, x] of atLeastOne.entries()) {
        const l = x?.line;
        yield [
          ...(i === 0 ? main : main.map((_, column) => column === 0 ? name : "")),
          x?.quantity, l ? [l.productTitle, l.variantTitle].filter((p) => p && p !== "Default Title").join(" - ") : "", x ? amount(x.priceMinor.toString()) : "", "", l?.sku, l?.requiresShipping,
          x ? x.taxMinor > 0n : "", x ? (x.fulfilled >= x.quantity ? "fulfilled" : "pending") : "",
          ...(i === 0 ? extra : extra.map(() => "")), x ? amount(x.discountMinor.toString()) : "", ...(i === 0 ? taxes : taxes.map(() => "")),
          ...(i === 0 ? [order.phone, paid?.stripeObjectId, providerIds, "", "", "", canonicalJson(history)] : Array<string>(7).fill("")),
          x?.gift === null || x === null ? "" : String(x.gift),
        ];
      }
    }
    cursor = page.nextCursor;
  } while (cursor);
}
