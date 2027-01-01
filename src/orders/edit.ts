// Editing an order after it was placed: add a line, change a line's quantity, remove a line. A request carries the whole list of changes and
// they are applied together, or none is.
//
// No money moves. The order's totals, its payment and its refunds stay as they were; the edit row records what the change did to the price
// (`price_difference_minor`, positive when the customer owes more) and the order's detail shows the current total and what is owed. A person
// settles the difference: an invoice for more, `cm.payment.refund` for less. Tax follows the edited lines. Shipping stays as placed.
//
// The placed lines stay as they were (they are immutable history): a changed quantity is `edited_quantity`, and a line the edit added is a new
// row marked with the edit's id. Stock follows the quantities: more units commit stock, fewer give it back (ledger entries of the edit).
// A line cannot go below what has shipped.
import { currentTotalDelta, listedWithTax, orderPrices, pricesHoldTax, retainedReturnFees, statedBeyondPaid } from "./imported-refunds.ts";
import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { UserError, WriteError } from "../admin/input.ts";
import { withTx } from "../db/client.ts";
import type { Db, Tx } from "../db/client.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { TaxError } from "../tax/quote.ts";
import { protectReturnCredits } from "../returns/store.ts";
import { applyMerchandiseCredits } from "./edit-tax-transfers.ts";
import { quoteEditChanges, splitEditAdditions } from "./edit-tax-quote.ts";
import type { EditTaxLine } from "./edit-tax-quote.ts";
import { orderEdits, orderLines, orders, variants, products } from "../db/schema.ts";
import { databaseTime, uuidV7At } from "./money-clock.ts";
import { orderEditUnitPrice } from "../markets/store.ts";
import type { OrderEditChange, OrderLineComponent } from "../db/schema.ts";
import { bundleParts } from "../bundles/stock.ts";
import { gid } from "../format.ts";
import { array, int, lockOrder, obj, optStr, orderPayload, queueEvent, str, uuidOf } from "./common.ts";
import type { OrderRow } from "./common.ts";
import { fenceRefusal } from "./fence.ts";
import { moveEditedStock, type StockCut } from "./edit-stock.ts";
import { perVariant } from "./stock.ts";
import { absorbedByCuts } from "./paid-units-loader.ts";
import { lineStates, orderedQuantity, refreshFulfillmentState } from "./state.ts";
import { maxMinor, multiplyMinor, positiveMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { shopCurrentParts } from "../money/shopify.ts";

export type EditOp =
  | { op: "add"; variantId: string; quantity: number }
  | { op: "set_quantity"; lineId: string; quantity: number }
  | { op: "remove"; lineId: string };
export type EditInput = { by: string; note: string | null; ops: EditOp[] };

export function editInput(raw: unknown): EditInput {
  const input = obj(raw, "body");
  const ops = array(input.changes, "changes", 50).map((c, i): EditOp => {
    const change = obj(c, `changes[${i}]`);
    if (change.op === "add") return { op: "add", variantId: uuidOf(change.variantId, `changes[${i}].variantId`), quantity: int(change.quantity, `changes[${i}].quantity`, 1, 10_000) };
    if (change.op === "set_quantity") return { op: "set_quantity", lineId: uuidOf(change.lineId, `changes[${i}].lineId`), quantity: int(change.quantity, `changes[${i}].quantity`, 0, 10_000) };
    if (change.op === "remove") return { op: "remove", lineId: uuidOf(change.lineId, `changes[${i}].lineId`) };
    throw new WriteError(400, `changes[${i}].op must be add, set_quantity or remove`);
  });
  if (!ops.length) throw new WriteError(400, "changes must hold at least one change");
  const touched = ops.flatMap((o) => (o.op === "add" ? [] : [o.lineId]));
  if (new Set(touched).size !== touched.length) throw new WriteError(400, "changes names an order line twice");
  return { by: str(input.by, "by", 200), note: optStr(input.note, "note") ?? null, ops };
}

/** What a line of `quantity` units costs: the price of the units, less the same share of the line's discount as placed. */
export function netOf(line: { quantity: number; unitPriceMinor: bigint; discountMinor: bigint }, quantity: number): bigint {
  return line.unitPriceMinor * BigInt(quantity) - (line.discountMinor * BigInt(quantity)) / BigInt(line.quantity);
}

/**
 * What a line costs at `quantity` units now: `netOf`, less the discount an edit gave the line (db/0287), which scales with the quantity the
 * line has now. A line standing at 0 units has no edit discount to scale.
 */
export function lineNetAt(line: { quantity: number; unitPriceMinor: bigint; discountMinor: bigint; editDiscountMinor: bigint; editedQuantity: number | null }, quantity: number): bigint {
  const now = line.editedQuantity ?? line.quantity;
  const edit = now > 0 ? (line.editDiscountMinor * BigInt(quantity)) / BigInt(now) : 0n;
  return netOf(line, quantity) - edit;
}

/** The order's current total: as placed, plus what every edit did to it. */
/** What the order costs now: the placed total, every edit's difference, and the exchange balances it was paid (db/0719), which bought the exchange items. */
export const currentTotal = (order: Pick<OrderRow, "totalMinor" | "exchangePaidMinor">, edits: { priceDifferenceMinor: bigint }[]): bigint =>
  edits.reduce((n, e) => n + e.priceDifferenceMinor, order.totalMinor + order.exchangePaidMinor);

type SubtotalParts = { tipMinor?: bigint; dutyMinor?: bigint; importTaxMinor?: bigint; customsFeeMinor?: bigint }
  & Pick<OrderRow, "subtotalMinor" | "discountMinor" | "shippingMinor" | "taxMinor">;

export function orderSubtotals(
  order: SubtotalParts & Pick<OrderRow, "shopSubtotalMinor" | "shopDiscountMinor">,
  editedTotalMinor: bigint,
  shown: SubtotalParts = order,
) {
  const placedMinor = subtractMinor(shown.subtotalMinor, shown.discountMinor);
  const shopMinor = shown.subtotalMinor === order.subtotalMinor && shown.discountMinor === order.discountMinor
    && order.shopSubtotalMinor !== null && order.shopDiscountMinor !== null
    ? subtractMinor(order.shopSubtotalMinor, order.shopDiscountMinor) : null;
  const currentMinor = subtractMinor(
    editedTotalMinor,
    shown.shippingMinor,
    shown.taxMinor,
    order.tipMinor ?? 0n,
    order.dutyMinor ?? 0n,
    order.importTaxMinor ?? 0n,
    order.customsFeeMinor ?? 0n,
  );
  return {
    placed: { minor: placedMinor, shopMinor },
    current: { minor: currentMinor, shopMinor: currentMinor === placedMinor ? shopMinor : null },
  };
}

/**
 * Before pre-import adjustments and the zero floor: `currentTotal` less what live refunds took off its items, its shipping and
 * their tax. Read as the refund code reads a refund (orders/refund.ts evaluateRefund): a line is worth its subtotal, or
 * its amount on a row from before the subtotal was kept; shipping and tax are the refund row's. A refund that names no line, no shipping and no
 * tax is money alone (goodwill) and takes nothing off. Tax is the rows' or, when a refund keeps it on its lines only, the lines'; a native row's
 * tax already holds its lines' tax, so the larger of the two is counted, never both. For display only: the balance code keeps `currentTotal`.
 * An imported refund that kept a fee took off what it stated, not what it paid: the freight and tax it stated beyond its rows are kept in the
 * order's history (orders/imported-refunds.ts) and taken off too (Codex IMPREV6 #1). A native order has none.
 */
export function rawDisplayCurrentTotal(
  order: Pick<OrderRow, "totalMinor" | "exchangePaidMinor" | "source" | "shopifyHistory">,
  edits: { priceDifferenceMinor: bigint }[],
  refunds: { id: string; status: string; shippingMinor: bigint; taxMinor: bigint; dutyMinor?: bigint; importTaxMinor?: bigint; customsFeeMinor?: bigint }[],
  refundLines: { refundId: string; amountMinor: bigint; subtotalMinor: bigint; taxMinor: bigint }[],
): bigint {
  const { live, lines, beyond, tax } = refundsTaken(order, refunds, refundLines);
  const taken = sumMinor([
    ...lines.map((l) => (l.subtotalMinor > 0n ? l.subtotalMinor : l.amountMinor)),
    ...live.map((r) => r.shippingMinor),
    ...live.map((r) => r.dutyMinor ?? 0n),
    ...live.map((r) => r.importTaxMinor ?? 0n),
    ...live.map((r) => r.customsFeeMinor ?? 0n),
    ...beyond.map((b) => b.shipping),
    tax,
  ]);
  // An imported order's current total holds what its returns kept as fees, as Shopify's currentTotalPriceSet does (0 on a native order).
  return subtractMinor(sumMinor([currentTotal(order, edits), retainedReturnFees(order)]), taken);
}

/** Apply Shopify's pre-import adjustment once, leaving later edits and refunds in the running total. */
export function displayCurrentTotal(...args: Parameters<typeof rawDisplayCurrentTotal>): bigint {
  return positiveMinor(sumMinor([rawDisplayCurrentTotal(...args), currentTotalDelta(args[0])]));
}

/**
 * A native order's current money (Shopify's current* fields): its line items after discounts, discounts, shipping and tax after its edits and its
 * live refunds, read as displayCurrentTotal reads them, so the subtotal, shipping and tax add up to it. An edit's tax is tax, not subtotal. A
 * refunded line takes off its subtotal, and the discount on its units (their price less that subtotal); a refund's shipping takes off shipping;
 * the tax refunds gave back takes off tax. Edits leave the discounts as placed. A market order's subtotal, shipping and tax in shop money add up to
 * its current total in shop money (money/shopify.ts shopCurrentParts); `shop` is null for an order in the shop's currency.
 */
export function currentOrderMoney(
  order: SubtotalParts & Pick<OrderRow, "taxesIncluded" | "shippingTaxMinor" | "totalMinor" | "exchangePaidMinor" | "source" | "shopifyHistory" | "shopSubtotalMinor" | "shopDiscountMinor"
    | "currency" | "shopCurrency" | "exchangeRate" | "shopShippingMinor" | "shopTaxMinor" | "shopTotalMinor">,
  edits: { priceDifferenceMinor: bigint; taxDifferenceMinor: bigint; shippingDifferenceMinor?: bigint }[],
  refunds: { id: string; status: string; shippingMinor: bigint; taxMinor: bigint; dutyMinor?: bigint; importTaxMinor?: bigint; customsFeeMinor?: bigint }[],
  refundLines: { refundId: string; orderLineId: string; quantity: number; amountMinor: bigint; subtotalMinor: bigint; taxMinor: bigint }[],
  unitPrices: ReadonlyMap<string, bigint>,
) {
  const { live, lines, tax } = refundsTaken(order, refunds, refundLines);
  const editTax = sumMinor(edits.map((e) => e.taxDifferenceMinor));
  const editShipping = sumMinor(edits.map((e) => e.shippingDifferenceMinor ?? 0n));
  const taken = lines.map((l) => ({ line: l, subtotal: l.subtotalMinor > 0n ? l.subtotalMinor : l.amountMinor }));
  const { current } = orderSubtotals(order, subtractMinor(currentTotal(order, edits), editTax, editShipping, ...taken.map((t) => t.subtotal)));
  const unitsDiscount = ({ line, subtotal }: (typeof taken)[number]) =>
    positiveMinor(subtractMinor(multiplyMinor(unitPrices.get(line.orderLineId) ?? 0n, BigInt(line.quantity)), subtotal));
  const returnedShippingTax = positiveMinor(subtractMinor(tax, ...lines.map((l) => l.taxMinor)));
  const shippingTax = order.taxesIncluded ? positiveMinor(subtractMinor(order.shippingTaxMinor ?? 0n, returnedShippingTax)) : 0n;
  const shippingMinor = positiveMinor(subtractMinor(sumMinor([order.shippingMinor, editShipping, shippingTax]), ...live.map((r) => r.shippingMinor)));
  const refundedImportTax = sumMinor(live.map((r) => r.importTaxMinor ?? 0n));
  const effectiveOrderTax = sumMinor([order.taxMinor, order.importTaxMinor ?? 0n]);
  const taxMinor = positiveMinor(subtractMinor(sumMinor([effectiveOrderTax, editTax]), sumMinor([tax, refundedImportTax])));
  const currentDutyMinor = positiveMinor(subtractMinor(order.dutyMinor ?? 0n, ...live.map((r) => r.dutyMinor ?? 0n)));
  const currentCustomsFeeMinor = positiveMinor(subtractMinor(order.customsFeeMinor ?? 0n, ...live.map((r) => r.customsFeeMinor ?? 0n)));
  const other = sumMinor([order.tipMinor ?? 0n, currentDutyMinor, currentCustomsFeeMinor]);
  const subtotal = order.taxesIncluded
    ? { minor: positiveMinor(subtractMinor(sumMinor([current.minor, taxMinor]), shippingTax)), shopMinor: null }
    : current.minor < 0n ? { minor: 0n, shopMinor: null } : current;
  const shop = shopCurrentParts(order, { subtotal: subtotal.minor, subtotalShop: subtotal.shopMinor, shipping: shippingMinor, tax: taxMinor,
    total: displayCurrentTotal(order, edits, refunds, refundLines), other });
  return {
    subtotal: { minor: subtotal.minor, shopMinor: shop?.subtotal ?? subtotal.shopMinor },
    discountMinor: positiveMinor(subtractMinor(order.discountMinor, ...taken.map(unitsDiscount))),
    shippingMinor,
    taxMinor,
    dutyMinor: currentDutyMinor,
    customsFeeMinor: currentCustomsFeeMinor,
    shop,
  };
}

/**
 * An imported order's subtotal as Shopify shows it (subtotalPriceSet, the webhook's subtotal_price): its line items after their own discounts,
 * with the tax inside when its prices hold it (orderPrices), or null when the line items' own discount is not known (lineItemsDiscount): a surface
 * then shows its m1/v1 subtotals, computed as m1/v1 computed them. `orderLines` are read only when the prices hold the tax.
 */
export function importedSubtotal(order: Parameters<typeof orderPrices>[0], orderLines: Parameters<typeof orderPrices>[1]) {
  const shown = orderPrices(order, orderLines);
  return shown.lineDiscountMinor === null ? null : orderSubtotals(order, order.totalMinor, { ...shown, discountMinor: shown.lineDiscountMinor }).placed;
}

/**
 * An imported order's subtotal and current subtotal as Shopify shows them (subtotalPriceSet and currentSubtotalPriceSet; the order webhook's
 * subtotal_price and current_subtotal_price): importedSubtotal, then less what its live refunds gave back for line items, or null when
 * importedSubtotal is: no refund is taken off a subtotal this does not know. A refund line gives back its subtotal (its amount on a row with
 * none), with its tax when the prices hold the tax, and with the tax a refund that kept a fee stated beyond what it paid (statedBeyondPaid). A
 * refund of an amount alone or of shipping takes nothing off. An imported order takes no edit (orders/common.ts).
 */
export function importedSubtotals(
  order: Parameters<typeof orderPrices>[0],
  orderLines: Parameters<typeof orderPrices>[1],
  refunds: { id: string; status: string; shippingMinor: bigint; taxMinor: bigint }[],
  refundLines: { refundId: string; amountMinor: bigint; subtotalMinor: bigint; taxMinor: bigint }[],
) {
  const placed = importedSubtotal(order, orderLines);
  if (placed === null) return null;
  const { lines, beyond } = refundsTaken(order, refunds, refundLines);
  const holdsTax = pricesHoldTax(order) || listedWithTax(order);
  const back = sumMinor([
    ...lines.map((l) => sumMinor([l.subtotalMinor > 0n ? l.subtotalMinor : l.amountMinor, holdsTax ? l.taxMinor : 0n])),
    ...(holdsTax ? beyond.flatMap((b) => Object.values(b.lines)) : []),
  ]);
  const currentMinor = positiveMinor(subtractMinor(placed.minor, back));
  return { placed, current: { minor: currentMinor, shopMinor: currentMinor === placed.minor ? placed.shopMinor : null } };
}

/** The tax the order's live refunds gave back, read as displayCurrentTotal reads it. The order webhook's current_total_tax takes it off the order's tax. */
export function refundedTax(
  order: Pick<OrderRow, "source" | "shopifyHistory">,
  refunds: { id: string; status: string; shippingMinor: bigint; taxMinor: bigint }[],
  refundLines: { refundId: string; amountMinor: bigint; subtotalMinor: bigint; taxMinor: bigint }[],
): bigint {
  return refundsTaken(order, refunds, refundLines).tax;
}

function refundsTaken<R extends { id: string; status: string; taxMinor: bigint }, L extends { refundId: string; taxMinor: bigint }>(
  order: Pick<OrderRow, "source" | "shopifyHistory">, refunds: R[], refundLines: L[]) {
  const live = refunds.filter((r) => r.status !== "failed");
  const liveIds = new Set(live.map((r) => r.id));
  const lines = refundLines.filter((l) => liveIds.has(l.refundId));
  const beyond = order.source !== null ? [...statedBeyondPaid(order.shopifyHistory).values()] : [];
  const tax = maxMinor(sumMinor([...live.map((r) => r.taxMinor), ...beyond.map((b) => b.tax)]),
    sumMinor([...lines.map((l) => l.taxMinor), ...beyond.flatMap((b) => Object.values(b.lines))]));
  return { live, lines, beyond, tax };
}

export async function prepareEdit(tx: Tx, orgId: string, ref: string, input: EditInput) {
  const order = await lockOrder(tx, orgId, ref);
  if (order.status === "cancelled") throw new WriteError(409, `order #${order.number} is cancelled`);
  // The fence (orders/fence.ts): no edit once an item refund or a return is open on the order.
  const fenced = await fenceRefusal(tx, order, "edit");
  if (fenced) throw new WriteError(409, fenced);
  if (order.holdReason !== null && order.holdResolution === null) throw new WriteError(409, `order #${order.number} is on hold: a person must end the hold first`);
  const states = await lineStates(tx, orgId, order.id);
  const draftId = randomUUIDv7(); // names the tax quote; applyEdit mints the edit's own id
  const changes: OrderEditChange[] = [];
  const stock: { variantId: string | null; quantity: number; components?: OrderLineComponent[] }[] = [];
  let difference = 0n;
  const lines: EditTaxLine[] = [];
  const additions: (typeof orderLines.$inferInsert)[] = [];
  const edited: { id: string; line: typeof orderLines.$inferSelect; quantity: number; editDiscountMinor: bigint }[] = [];
  const cuts: (StockCut & { cutUnits: number; cutMinor: bigint })[] = []; // the stock side (edit-stock.ts) and the paid-units side (paid-units.ts) of each cut

  for (const op of input.ops) {
    if (op.op === "add") {
      const [variant] = await tx.select({
        id: variants.id, productId: variants.productId, title: variants.title, sku: variants.sku, priceMinor: variants.priceMinor, currency: variants.currency,
        taxable: variants.taxable, requiresShipping: variants.requiresShipping, productTitle: products.title,
      }).from(variants).innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId))).where(and(eq(variants.orgId, orgId), eq(variants.id, op.variantId)));
      if (!variant) throw new WriteError(404, `variant ${op.variantId} not found`);
      // Priced in the order's market and currency, at the rate the order froze (MQ6: MKT x ORD).
      const unitPriceMinor = await orderEditUnitPrice(tx, order, variant);
      if (unitPriceMinor === null) throw new WriteError(409, `the variant is priced in ${variant.currency}, the order is in ${order.currency}`);
      const id = randomUUIDv7();
      const components = (await bundleParts(tx, orgId, [variant.id])).get(variant.id) ?? [];
      additions.push({
        orgId, id, orderId: order.id, variantId: variant.id, productId: variant.productId, productTitle: variant.productTitle, variantTitle: variant.title, sku: variant.sku,
        quantity: op.quantity, unitPriceMinor, requiresShipping: variant.requiresShipping, addedByEditId: draftId, components,
      });
      const net = unitPriceMinor * BigInt(op.quantity);
      difference = sumMinor([difference, net]);
      lines.push({ id, quantity: op.quantity, fromQuantity: 0, totalMinor: net, fromTotalMinor: 0n, fromTaxMinor: 0n, taxReference: null, sourceEditId: null, productId: variant.productId, variantId: variant.id, taxable: variant.taxable });
      stock.push({ variantId: variant.id, quantity: op.quantity, components });
      changes.push({ op: "add", lineId: id, variantId: variant.id, title: `${variant.productTitle}${variant.title && variant.title !== "Default Title" ? ` / ${variant.title}` : ""}`, fromQuantity: 0, toQuantity: op.quantity, unitPriceMinor: unitPriceMinor.toString() });
      continue;
    }
    const state = states.find((s) => s.line.id === op.lineId);
    if (!state) throw new WriteError(400, `order line ${op.lineId} is not on order #${order.number}`);
    const to = op.op === "remove" ? 0 : op.quantity;
    if (to === state.ordered) throw new WriteError(400, `"${state.line.productTitle}" already has a quantity of ${to}`);
    if (to < state.fulfilled) throw new WriteError(409, `${state.fulfilled} of "${state.line.productTitle}" has shipped; cancel its fulfilment before taking it below that`);
    const floor = state.fulfilled + state.cancelledByRefund;
    if (to < floor) throw new WriteError(409, `${state.cancelledByRefund} of "${state.line.productTitle}" was already cancelled by a refund; cannot take quantity below ${floor}`);
    const net = lineNetAt(state.line, to);
    const before = lineNetAt(state.line, state.ordered);
    difference = sumMinor([difference, subtractMinor(net, before)]);
    lines.push({ id: state.line.id, quantity: to, fromQuantity: state.ordered, totalMinor: net, fromTotalMinor: before, fromTaxMinor: state.line.editedTaxMinor ?? state.line.taxMinor, taxReference: state.line.taxReference, sourceEditId: state.line.addedByEditId, taxRecoveryState: state.line.taxRecoveryState, productId: state.line.productId, variantId: state.line.variantId });
    if (to < state.ordered) cuts.push({ lineId: state.line.id, units: state.ordered - to, variantId: state.line.variantId, components: state.line.components, restock: true, cutUnits: state.ordered - to, cutMinor: subtractMinor(before, net) });
    stock.push({ variantId: state.line.variantId, quantity: to - state.ordered, components: state.line.components });
    edited.push({ id: state.line.id, line: state.line, quantity: to, editDiscountMinor: to === 0 || state.ordered === 0 ? 0n : (state.line.editDiscountMinor * BigInt(to)) / BigInt(state.ordered) });
    changes.push({
      op: to === 0 ? "remove" : "set_quantity", lineId: state.line.id, variantId: state.line.variantId,
      title: `${state.line.productTitle}${state.line.variantTitle && state.line.variantTitle !== "Default Title" ? ` / ${state.line.variantTitle}` : ""}`,
      fromQuantity: state.ordered, toQuantity: to, unitPriceMinor: state.line.unitPriceMinor.toString(),
    });
  }

  return { order, draftId, changes, stock, difference, additions, edited, lines, cuts };
}

export async function editOrder(db: Db, stripe: StripePort | undefined, orgId: string, ref: string, input: EditInput, now: Date) {
  const plan = await withTx(db, tx => prepareEdit(tx, orgId, ref, input));
  let quote: Awaited<ReturnType<typeof quoteEditChanges>>;
  try {
    quote = await quoteEditChanges(db, stripe, plan.order, plan.lines, `edit-${plan.draftId}`);
  } catch (e) {
    if (e instanceof TaxError) throw new UserError(409, e.message, { field: null, code: "TAX_RECALCULATION_REQUIRED" });
    throw e;
  }
  return withTx(db, async (tx) => {
    const locked = await lockOrder(tx, orgId, ref);
    if (locked.version !== plan.order.version) throw new WriteError(409, "The order changed while its tax was being calculated. Retry the edit.");
    // The fence is asked again under the lock the edit commits under: a refund by item can start without changing the order's version.
    const fenced = await fenceRefusal(tx, locked, "edit");
    if (fenced) throw new WriteError(409, fenced);
    return applyEdit(tx, orgId, input, now, plan, quote);
  });
}

export async function applyEdit(tx: Tx, orgId: string, input: EditInput, now: Date, plan: Awaited<ReturnType<typeof prepareEdit>>, quote: Awaited<ReturnType<typeof quoteEditChanges>>) {
  const { order, changes, stock, additions: quotedAdditions, edited, cuts } = plan;
  // The edit's id is its place in the order's money timeline (edit-balance.ts): minted here, under the lock it commits under, not when it was prepared.
  // The database clock, taken as the lock is held (the caller took it just before), as a Base ask is stamped (governance/base.ts): see edit-session.ts commitSession.
  const editId = uuidV7At(await databaseTime(tx));
  for (const line of quotedAdditions) line.addedByEditId = editId;
  await protectReturnCredits(tx, orgId, order.id, edited.map(e => ({
    line: e.line, quantity: e.quantity, net: subtractMinor(netOf(e.line, e.quantity), e.editDiscountMinor), tax: BigInt(quote.lineTaxes[e.id]),
  })));
  for (const c of changes) if (quote.credits[c.lineId]) c.taxCredit = quote.credits[c.lineId];
  for (const c of changes) {
    const line = plan.lines.find(l => l.id === c.lineId)!;
    const taxChange = subtractMinor(BigInt(quote.lineTaxes[line.id] ?? line.fromTaxMinor), line.fromTaxMinor);
    c.grossMinor = sumMinor([subtractMinor(line.totalMinor, line.fromTotalMinor), taxChange]).toString();
    c.taxChangeMinor = taxChange.toString();
  }
  for (const line of quotedAdditions) {
    line.taxMinor = BigInt(quote.lineTaxes[line.id]);
    line.taxRecoveryState = "known";
    line.taxReference = quote.calculationId ? line.id : null;
  }
  const additions = order.taxesIncluded ? splitEditAdditions(quotedAdditions, changes) : quotedAdditions;
  const included = order.taxesIncluded ? sumMinor(additions.map(line => line.taxMinor ?? 0n)) : 0n;
  const difference = subtractMinor(sumMinor([plan.difference, quote.taxDifferenceMinor]), included);
  // A cut that takes units off a line a refund had already paid back says so (orders/paid-units.ts), so those units are not paid back a second time.
  const absorbed = await absorbedByCuts(tx, order, cuts);
  for (const c of changes) if (absorbed.has(c.lineId)) c.absorbed = absorbed.get(c.lineId);
  const [edit] = await tx.insert(orderEdits).values({ orgId, id: editId, orderId: order.id, actor: input.by, note: input.note, changes, priceDifferenceMinor: difference, taxDifferenceMinor: quote.taxDifferenceMinor, taxCalculationId: quote.calculationId, taxCollectionCalculationId: quote.collectionCalculationId, allocatedPaidMinor: 0n, createdAt: now }).returning();
  await applyMerchandiseCredits(tx, order, edit);
  if (additions.length) await tx.insert(orderLines).values(additions);
  for (const e of edited) await tx.update(orderLines).set({ editedQuantity: e.quantity, editedTaxMinor: BigInt(quote.lineTaxes[e.id]), editDiscountMinor: e.editDiscountMinor }).where(and(eq(orderLines.orgId, orgId), eq(orderLines.id, e.id)));

  await moveEditedStock(tx, orgId, order, editId, { keep: perVariant(stock), writeOff: new Map(), cuts });

  await tx.update(orders).set({ editedAt: now, updatedAt: now, version: sql`${orders.version} + 1` }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
  const [fresh] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
  const after = await refreshFulfillmentState(tx, fresh, now);
  const line = (c: OrderEditChange) => ({ id: c.lineId, variant_id: c.variantId, title: c.title, quantity: c.toQuantity, delta: c.toQuantity - c.fromQuantity });
  await queueEvent(tx, orgId, "orders/edited", {
    order_edit: {
      id: edit.id, admin_graphql_api_id: gid("OrderEdit", edit.id), order_id: Number(order.legacyId), created_at: now.toISOString(), staff_note: input.note, edited_by: input.by,
      line_items: { additions: changes.filter((c) => c.op === "add").map(line), removals: changes.filter((c) => c.op !== "add" && c.toQuantity < c.fromQuantity).map(line) },
      price_difference_minor: difference.toString(), tax_difference_minor: quote.taxDifferenceMinor.toString(),
    },
    order: orderPayload(after),
  });
  return { order: after, edit };
}

export { orderedQuantity };
