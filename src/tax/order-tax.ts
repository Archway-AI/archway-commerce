import { and, eq, isNull, sql } from "drizzle-orm";
import { activeTaxRoute, type TaxClient } from "./operations.ts";
import type { Queryable } from "../db/client.ts";
import { checkouts, customers, draftOrders, orderEdits, orders, shops, taxAccounts } from "../db/schema.ts";
import type { OrderRow } from "../orders/common.ts";
import { TaxError, addressOf, quoteTax } from "./quote.ts";
import type { TaxProviderId } from "./port.ts";
import type { TaxLine, TaxQuote } from "./quote.ts";
import { mergeByReference, storedLineGrossMinor, storedLineNetMinor, type StoredLine } from "../money/tax-inclusive.ts";
import { sumMinor } from "../money/money.ts";
import { nonTaxableVariantIds, productTaxCodes, taxLineFields } from "./product-tax-code.ts";

/** The order's tax now: as charged, plus what each edit did to it. */
export async function currentOrderTax(db: Queryable, order: Pick<OrderRow, "orgId" | "id" | "taxMinor">): Promise<bigint> {
  const [row] = await db.select({ sum: sql<string>`coalesce(sum(${orderEdits.taxDifferenceMinor}), 0)` }).from(orderEdits).where(and(eq(orderEdits.orgId, order.orgId), eq(orderEdits.orderId, order.id)));
  return sumMinor([order.taxMinor, BigInt(row?.sum ?? "0")]);
}

/** The Stripe Tax transaction the order's sale was recorded as: its checkout's, or its own when it did not come from a checkout (a draft order). Null until the sale is recorded. */
export async function orderTaxTransaction(db: Queryable, orgId: string, orderId: string): Promise<string | null> {
  const [row] = await db.select({ own: orders.taxTransactionId, checkout: checkouts.taxTransactionId }).from(orders)
    .leftJoin(checkouts, and(eq(checkouts.orgId, orders.orgId), eq(checkouts.id, orders.checkoutId))).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
  return row?.checkout ?? row?.own ?? null;
}

type OrderTaxFacts = { mode: TaxProviderId; account: string | null; exempt: boolean; address: ReturnType<typeof addressOf> };

/** The shop's tax mode, the customer or completed draft's exemption, and where the order ships. */
async function factsOf(db: Queryable, order: Pick<OrderRow, "orgId" | "taxProvider" | "taxAccountId" | "customerId" | "draftOrderId" | "shippingAddress" | "billingAddress">): Promise<OrderTaxFacts> {
  // A saved, active non-Stripe route can opt into tax independently of legacy tax_mode.
  // An old Stripe binding alone must never turn a shop's tax back on.
  const [shop] = await db.select({ mode: shops.taxMode, provider: shops.taxProvider, account: shops.taxAccountId, active: taxAccounts.id }).from(shops)
    .leftJoin(taxAccounts, and(eq(taxAccounts.orgId, shops.orgId), eq(taxAccounts.id, order.taxAccountId ?? shops.taxAccountId),
      eq(taxAccounts.active, true), isNull(taxAccounts.retiredAt)))
    .where(eq(shops.orgId, order.orgId));
  const selected = order.taxProvider ?? shop?.provider ?? shop?.mode ?? "none";
  const mode = shop?.mode === "stripe_tax" || (selected !== "stripe_tax" && shop?.active) ? selected : "none";
  const [customer] = order.customerId ? await db.select({ exempt: customers.taxExempt }).from(customers).where(and(eq(customers.orgId, order.orgId), eq(customers.id, order.customerId))) : [];
  const [draft] = order.draftOrderId ? await db.select({ exempt: draftOrders.taxExempt }).from(draftOrders).where(and(eq(draftOrders.orgId, order.orgId), eq(draftOrders.id, order.draftOrderId))) : [];
  return { mode, account: order.taxAccountId ?? shop?.account ?? null, exempt: customer?.exempt === true || draft?.exempt === true, address: addressOf(order.shippingAddress) ?? addressOf(order.billingAddress) };
}

export function assertRecalculable(mode: TaxProviderId, order: Pick<OrderRow, "number" | "currency" | "taxMinor">): void {
  if (order.taxMinor > 0n && mode === "none") {
    throw new TaxError("NOT_RECALCULABLE", `order #${order.number} was charged tax (${order.currency} ${order.taxMinor} minor units) and the shop no longer calculates tax, so changing its lines cannot recalculate it`);
  }
}

/** A line names its product (`productId`) and variant (`variantId` / `taxable`) so product tax codes (db/0883) and variant taxability ride on the quote. */
type OrderTaxLine = (TaxLine | (StoredLine & { reference: string; quantity: number })) & { productId?: string | null; variantId?: string | null; taxable?: boolean };

export async function quoteOrderTax(db: Queryable, stripe: TaxClient | undefined, order: OrderRow, items: OrderTaxLine[], scope: string,
  shippingMinor = order.taxesIncluded ? sumMinor([order.shippingMinor, order.shippingTaxMinor ?? 0n]) : order.shippingMinor): Promise<TaxQuote> {
  const inclusive = order.taxesIncluded;
  const [codes, nonTaxable] = await Promise.all([
    productTaxCodes(db, order.orgId, items.map((line) => line.productId)),
    nonTaxableVariantIds(db, order.orgId, items.filter((line) => line.taxable === undefined).map((line) => line.variantId)),
  ]);
  const lines = mergeByReference(items.map(({ productId, variantId, taxable: explicitTaxable, ...line }): TaxLine => {
    const taxable = explicitTaxable ?? (variantId ? !nonTaxable.has(variantId) : true);
    return {
      ...("amountMinor" in line ? line : {
        reference: line.reference, quantity: line.quantity, amountMinor: inclusive ? storedLineGrossMinor(line) : storedLineNetMinor(line),
      }),
      ...taxLineFields({ taxable, taxCode: productId ? codes.get(productId) : null }),
    };
  }), line => line.reference, ["quantity", "amountMinor"]);
  const facts = await factsOf(db, order);
  const { mode, account } = facts;
  assertRecalculable(mode, order);
  const input = { scope, inclusive, currency: order.currency, lines, shippingMinor, address: facts.address, exempt: facts.exempt };
  if (!stripe || facts.exempt || mode === "none") return quoteTax(mode, stripe, input);
  const route = await activeTaxRoute(db, order.orgId, mode, account);
  return quoteTax(mode, stripe, input, undefined, undefined, { db, orgId: order.orgId, ...route });
}
