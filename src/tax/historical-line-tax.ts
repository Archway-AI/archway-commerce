import { and, eq, isNull, sql } from "drizzle-orm";
import { STRIPE_CLIENT_CALL, type HistoricalTaxLine, type HistoricalTaxSource, type StripePort } from "../checkout/stripe.ts";
import type { Db } from "../db/client.ts";
import type { SnapshotLine } from "../checkout/start.ts";
import { invoiceTax, renewalLineTaxes, type InvoiceTaxDetails } from "../subscriptions/invoice-tax.ts";
import { checkouts, providerEvents, subscriptionBillingAttempts, draftOrders, orderEdits, orderLines, orders } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { unsetLineTaxOwed } from "../orders/state.ts";
import { multiplyMinor, subtractMinor } from "../money/money.ts";

type Line = typeof orderLines.$inferSelect;
type Draft = typeof draftOrders.$inferSelect;

// Draft Stripe references were line-0, line-1, etc. Completed draft lines used fresh identifiers.
function draftReference(line: Line, lines: Draft["lines"] | null) {
  const candidates = lines?.flatMap((original, i) =>
    original.variantId === line.variantId && original.title === line.productTitle && original.quantity === line.quantity
      && BigInt(original.unitPriceMinor) === line.unitPriceMinor ? [`line-${i}`] : []) ?? [];
  return candidates.length === 1 ? candidates[0] : null;
}

async function renewalReceipt(db: Db, line: Line, checkoutId: string, invoiceId: string, contractId: string) {
  if (line.editedQuantity !== null || line.editDiscountMinor !== 0n) return null;
  const a = subscriptionBillingAttempts, p = providerEvents, c = checkouts;
  const [row] = await db.select({ lines: c.lines, shipping: c.shippingMinor, tax: c.taxMinor, event: p.payload }).from(a)
    .innerJoin(p, and(eq(p.orgId, a.orgId), eq(p.provider, "stripe"), eq(p.eventId, a.eventId), eq(p.type, "invoice.paid")))
    .innerJoin(c, and(eq(c.orgId, a.orgId), eq(c.id, checkoutId), eq(c.mode, "recurring")))
    .where(and(eq(a.orgId, line.orgId), eq(a.orderId, line.orderId), eq(a.contractId, contractId), eq(a.status, "success"), eq(a.stripeInvoiceId, invoiceId))).limit(1);
  const invoice = (row?.event as { data?: { object?: InvoiceTaxDetails & { id: string } } } | undefined)?.data?.object;
  if (!invoice || invoice.id !== invoiceId || row.shipping === null || invoiceTax(invoice) !== row.tax) return null;
  const lines = row.lines as SnapshotLine[];
  const matches = lines.flatMap((l, i) => l.variantId === line.variantId && l.quantity === line.quantity && BigInt(l.unitMinor) === line.unitPriceMinor ? [i] : []);
  return matches.length === 1 ? renewalLineTaxes(lines, row.shipping, invoice)[matches[0]] : null;
}

export async function recoverHistoricalLineTaxes(db: Db, stripe: StripePort, paymentsShop?: string) {
  // 0727 ran once: a line the old writer completed after it has no state. Its test, run again, marks the line pending, and this sweep recovers it.
  await db.execute(sql`update ${orderLines} set tax_recovery_state = 'pending' where ${unsetLineTaxOwed}${paymentsShop ? sql` and ${orderLines.orgId} = ${paymentsShop}` : sql``}`);
  const pending = await db.select({ line: orderLines, draftLines: draftOrders.lines, invoiceId: orders.stripeInvoiceId, contractId: orders.subscriptionContractId, checkoutId: orders.checkoutId, sessionId: orders.stripeCheckoutSessionId, calculation: orders.taxCalculationId, sale: orders.taxTransactionId,
    editCalculation: orderEdits.taxCollectionCalculationId, editSale: orderEdits.taxTransactionId, draftOrderId: orders.draftOrderId, orderTax: orders.taxMinor, orderShipping: orders.shippingMinor,
    sole: sql<boolean>`not exists (select 1 from ${orderLines} other where other.org_id = ${orderLines.orgId} and other.order_id = ${orderLines.orderId} and other.added_by_edit_id is null and other.id <> ${orderLines.id})` }).from(orderLines)
    .innerJoin(orders, and(eq(orders.orgId, orderLines.orgId), eq(orders.id, orderLines.orderId)))
    .leftJoin(draftOrders, and(eq(draftOrders.orgId, orders.orgId), eq(draftOrders.id, orders.draftOrderId)))
    .leftJoin(orderEdits, and(eq(orderEdits.orgId, orderLines.orgId), eq(orderEdits.id, orderLines.addedByEditId)))
    .where(and(eq(orderLines.taxRecoveryState, "pending"), paymentsShop ? eq(orderLines.orgId, paymentsShop) : undefined))
    .orderBy(sql`random()`).limit(50);
  const cache = new Map<string, HistoricalTaxLine[]>();
  let recovered = 0, review = 0, failed = 0;
  for (const row of pending) {
    const { line } = row;
    const where = and(eq(orderLines.orgId, line.orgId), eq(orderLines.id, line.id), eq(orderLines.taxRecoveryState, "pending"));
    const checkout = !!row.checkoutId && !line.addedByEditId;
    const reference = checkout ? line.variantId : line.addedByEditId ? line.id : draftReference(line, row.draftLines);
    const sources: HistoricalTaxSource[] = [];
    const sale = line.addedByEditId ? row.editSale : row.sale;
    const calc = line.addedByEditId ? row.editCalculation : row.calculation;
    if (checkout && row.sessionId) sources.push({ kind: "checkout", id: row.sessionId });
    if (!checkout && sale) sources.push({ kind: "transaction", id: sale });
    if (!checkout && calc) sources.push({ kind: "calculation", id: calc });
    const net = subtractMinor(multiplyMinor(line.unitPriceMinor, BigInt(line.quantity)), line.discountMinor, line.editDiscountMinor);
    let receipt: { taxMinor: bigint; reference: string | null } | null = null;
    try {
      if (row.draftOrderId && !line.addedByEditId && line.editedQuantity === null && line.editDiscountMinor === 0n && row.orderShipping === 0n && row.orderTax > 0n && row.sole) {
        // 0727's reading of a lone draft line with no shipping: it holds the order's tax.
        receipt = { taxMinor: row.orderTax, reference: row.calculation ? "line-0" : null };
      } else if (checkout && row.checkoutId && row.contractId && row.invoiceId && row.sessionId === `invoice:${row.invoiceId}`) {
        receipt = await renewalReceipt(db, line, row.checkoutId, row.invoiceId, row.contractId);
      } else if (reference && line.editedQuantity === null) {
        for (const source of sources) {
          const key = `${line.orgId}/${source.kind}/${source.id}`;
          let items = cache.get(key);
          if (!items) {
            try { items = await stripe.historicalTaxLines(source, STRIPE_CLIENT_CALL); }
            catch (error) {
              if ((error as { code?: string })?.code !== "resource_missing") throw error;
              items = [];
            }
            cache.set(key, items);
          }
          const candidates = items.filter(i => i.reference === reference && i.behavior === "exclusive" && i.quantity === line.quantity
            && BigInt(i.amount) === net && Number.isSafeInteger(i.tax) && i.tax >= 0);
          if (candidates.length === 1) {
            receipt = { taxMinor: BigInt(candidates[0].tax), reference: checkout ? null : candidates[0].reference };
            break;
          }
        }
      }
      if (receipt) {
        const saved = await db.update(orderLines).set({ editedTaxMinor: receipt.taxMinor, taxReference: receipt.reference, taxRecoveryState: "known" })
          .where(and(where, isNull(orderLines.editedQuantity), isNull(orderLines.editedTaxMinor))).returning({ id: orderLines.id });
        recovered += saved.length;
      } else {
        const marked = await db.update(orderLines).set({ taxRecoveryState: "review" }).where(where).returning({ id: orderLines.id });
        review += marked.length;
      }
    } catch (error) {
      failed++;
      logger.error("line_tax.history_read_failed", error, { orgId: line.orgId, orderId: line.orderId, lineId: line.id });
    }
  }
  return { recovered, review, failed };
}
