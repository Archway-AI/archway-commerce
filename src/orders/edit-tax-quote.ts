import { randomUUIDv7 } from "node:crypto";
import { and, eq, isNotNull } from "drizzle-orm";
import { orderEdits } from "../db/schema.ts";
import type { StripePort } from "../checkout/stripe.ts";
import type { Queryable } from "../db/client.ts";
import type { EditTaxCredit, OrderEditChange, orderLines } from "../db/schema.ts";
import { quoteOrderTax } from "../tax/order-tax.ts";
import { TaxError, shopTaxMode } from "../tax/quote.ts";
import type { OrderRow } from "./common.ts";
import { allocateIncludedTax, splitTaxInclusiveLine, storedLineGrossMinor } from "../money/tax-inclusive.ts";
import { minorAsNumber, money, multiplyMinor, negateMinor, shareMinor, subtractMinor, sumMinor } from "../money/money.ts";

export type EditTaxLine = {
  id: string; quantity: number; fromQuantity: number; totalMinor: bigint; fromTotalMinor: bigint;
  fromTaxMinor: bigint; taxReference: string | null; sourceEditId: string | null; taxRecoveryState?: string | null;
  /** The line's product and variant, whose tax code (db/0883) and taxability the quote carries. Null for a custom line. */
  productId?: string | null;
  variantId?: string | null;
  taxable?: boolean;
};

const roundedShare = (total: bigint, part: bigint, whole: bigint) => whole > 0n ? shareMinor(sumMinor([multiplyMinor(multiplyMinor(total, part), 2n), whole]), 1n, multiplyMinor(whole, 2n)) : 0n;

type Addition = typeof orderLines.$inferInsert;

export function splitEditAdditions(additions: Addition[], changes: OrderEditChange[]): Addition[] {
  return additions.flatMap(line => {
    const index = changes.findIndex(change => change.lineId === line.id);
    if (index < 0) throw new Error(`Missing order edit change for added line ${line.id}`);
    const change = changes[index];
    const quantity = BigInt(line.quantity);
    const rows = splitTaxInclusiveLine({ quantity, grossMinor: multiplyMinor(line.unitPriceMinor, quantity),
      discountMinor: line.editDiscountMinor ?? 0n, taxMinor: line.taxMinor ?? 0n });
    const parts = rows.map((row, i) => ({ ...line, id: i ? randomUUIDv7() : line.id, quantity: minorAsNumber(row.quantity),
      unitPriceMinor: row.unitPriceMinor, editDiscountMinor: row.discountMinor, taxMinor: row.taxMinor }));
    changes.splice(index, 1, ...parts.map((part, i) => ({ ...change, lineId: part.id, toQuantity: part.quantity,
      unitPriceMinor: String(part.unitPriceMinor), grossMinor: String(storedLineGrossMinor(rows[i])), taxChangeMinor: String(part.taxMinor),
      ...(i ? { taxReference: line.id } : {}) })));
    return parts;
  });
}

export function hasManualDraftTax(order: OrderRow) {
  return !!order.draftOrderId && !order.taxCalculationId && order.taxMinor > 0n;
}

export async function quoteEditChanges(db: Queryable, stripe: StripePort | undefined, order: OrderRow, lines: EditTaxLine[], scope: string, shippingDeltaMinor = 0n) {
  if (lines.some(l => (l.taxRecoveryState === "pending" || l.taxRecoveryState === "review") && l.totalMinor !== l.fromTotalMinor)) {
    throw new TaxError("NOT_RECALCULABLE", "The original line tax needs reconciliation before changing this line.");
  }
  const increases = lines.filter((line) => line.totalMinor > line.fromTotalMinor).map((line) => {
    const net = subtractMinor(line.totalMinor, line.fromTotalMinor);
    const included = order.taxesIncluded ? roundedShare(line.fromTaxMinor, net, line.fromTotalMinor) : 0n;
    return { reference: line.id, amountMinor: sumMinor([net, included]), quantity: Math.max(1, line.quantity - line.fromQuantity), productId: line.productId, variantId: line.variantId, taxable: line.taxable };
  });
  const shippingIncrease = shippingDeltaMinor > 0n ? shippingDeltaMinor : 0n;
  const manual = hasManualDraftTax(order) && await shopTaxMode(db, order.orgId) === "none";
  const additional = manual ? { taxMinor: 0n, calculationId: null, lineTaxes: undefined } : await quoteOrderTax(db, stripe, order, increases, scope + "-collection", shippingIncrease);
  let taxes = additional.lineTaxes;
  let shippingTaxAdded = 0n;
  if (order.taxesIncluded && (increases.length || shippingIncrease > 0n)) {
    const amounts = [...increases.map(line => line.amountMinor), ...(shippingIncrease > 0n ? [shippingIncrease] : [])];
    if (additional.taxMinor > sumMinor(amounts) || increases.some(({ reference, amountMinor }) => {
      const tax = taxes?.[reference] ?? 0n;
      return tax < 0n || tax > amountMinor;
    })) throw new TaxError("NOT_RECALCULABLE", "The quoted tax does not fit inside the edited prices.");
    const linesTaxSum = sumMinor(increases.map(l => taxes?.[l.reference] ?? 0n));
    if (!taxes || (shippingIncrease === 0n && linesTaxSum !== additional.taxMinor) || linesTaxSum > additional.taxMinor) {
      const allocated = allocateIncludedTax(money(additional.taxMinor, order.currency), amounts);
      taxes = Object.fromEntries(increases.map((line, i) => [line.reference, allocated[i]]));
      if (shippingIncrease > 0n) shippingTaxAdded = allocated[increases.length] ?? 0n;
    } else if (shippingIncrease > 0n) {
      shippingTaxAdded = subtractMinor(additional.taxMinor, linesTaxSum);
    }
  } else if (shippingIncrease > 0n) {
    const linesTaxSum = sumMinor(increases.map(l => taxes?.[l.reference] ?? 0n));
    shippingTaxAdded = additional.taxMinor >= linesTaxSum ? subtractMinor(additional.taxMinor, linesTaxSum) : 0n;
  }
  const lineTaxes: Record<string, string> = {};
  const credits: Record<string, EditTaxCredit> = {};
  let creditTax = 0n;
  for (const line of lines) {
    if (line.totalMinor < line.fromTotalMinor) {
      const taxLeft = roundedShare(line.fromTaxMinor, line.totalMinor, line.fromTotalMinor);
      const tax = subtractMinor(line.fromTaxMinor, taxLeft);
      const base = subtractMinor(line.fromTotalMinor, line.totalMinor);
      lineTaxes[line.id] = taxLeft.toString();
      credits[line.id] = { reference: line.taxReference, sourceEditId: line.sourceEditId, amountMinor: base.toString(), taxMinor: tax.toString() };
      creditTax = sumMinor([creditTax, tax]);
    } else {
      lineTaxes[line.id] = sumMinor([line.fromTaxMinor, taxes?.[line.id] ?? 0n]).toString();
    }
  }
  let shippingTaxCredit = 0n;
  if (shippingDeltaMinor < 0n && order.shippingTaxMinor !== null && order.shippingTaxMinor > 0n && order.shippingMinor > 0n) {
    const reduction = negateMinor(shippingDeltaMinor);
    const capped = reduction < order.shippingMinor ? reduction : order.shippingMinor;
    shippingTaxCredit = roundedShare(order.shippingTaxMinor, capped, order.shippingMinor);
    if (shippingTaxCredit > order.shippingTaxMinor) shippingTaxCredit = order.shippingTaxMinor;
    creditTax = sumMinor([creditTax, shippingTaxCredit]);
  }
  if (Object.keys(credits).length) {
    const history = await db.select({ changes: orderEdits.changes }).from(orderEdits).where(and(
      eq(orderEdits.orgId, order.orgId), eq(orderEdits.orderId, order.id), isNotNull(orderEdits.taxCalculationId)));
    for (const previous of history) for (const change of previous.changes) {
      if (credits[change.lineId] && change.op === "set_quantity" && !change.taxCredit && change.toQuantity >= change.fromQuantity) {
        credits[change.lineId].needsReconciliation = true;
      }
    }
  }
  const taxDifferenceMinor = subtractMinor(additional.taxMinor, creditTax);
  const shippingTaxMinor = subtractMinor(shippingTaxAdded, shippingTaxCredit).toString();
  return { taxDifferenceMinor, lineTaxes, credits, shippingTaxMinor, calculationId: additional.calculationId, collectionCalculationId: additional.calculationId };
}
