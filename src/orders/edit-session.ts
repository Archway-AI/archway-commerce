// Staged order edits, shaped on Shopify's Admin GraphQL order edit flow (orderEditBegin, orderEditAddVariant, orderEditAddCustomItem,
// orderEditSetQuantity, orderEditAddLineItemDiscount, orderEditRemoveDiscount, orderEditCommit).
//
// A session is the CalculatedOrder: a copy of the order's lines that a person changes freely. Every change is written to the session and the
// calculation is run again by the pricing engine (src/pricing). The order itself does not change until the session is committed. A commit:
//   * turns the staged lines into the order's lines (quantities, added lines, the discount an edit gave a line) and writes one cm__order_edits row;
//   * moves stock: more units commit stock, fewer give it back (or write it off when the person said not to restock);
//   * leaves a signed balance: what the customer now owes (positive) or what the shop may refund (negative);
//   * queues `orders/edited` and `orders/updated`.
// The caller then collects an increase with a Stripe payment link (collectBalance, after the transaction: Stripe is never called inside one),
// or marks it paid; a decrease is refunded through the existing cm.payment.refund.
// The tax difference is part of the edit's price difference, so the balance, the payment link and the refund carry it. Shipping is the order's as placed.
import { protectReturnCredits } from "../returns/store.ts";
import { balanceAtTotal } from "./edit-balance.ts";
import { randomUUIDv7 } from "node:crypto";
import { placedShippingId } from "../events/archway-v1.ts";
import { databaseTime, uuidV7At } from "./money-clock.ts";
import { and, asc, eq, sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { bundleParts } from "../bundles/stock.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { orderEditSessions, orderEdits, orderLines, orders, products, variants } from "../db/schema.ts";
import type { SessionTaxQuote } from "../db/schema.ts";
import { orderEditUnitPrice } from "../markets/store.ts";
import type { OrderEditChange, OrderEditShippingChange, OrderLineComponent, StagedDiscount, StagedLine, StagedShippingLine } from "../db/schema.ts";
import { fractionDigits, gid, parseGid } from "../format.ts";
import { priceRequest, toEngineTime } from "../pricing/engine.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { assertRecalculable, currentOrderTax } from "../tax/order-tax.ts";
import { TaxError, shopTaxMode } from "../tax/quote.ts";
import type { EngineDiscount, EngineLine } from "../pricing/engine.ts";
import { fenceRefusal } from "./fence.ts";
import { int, lockOrder, obj, optStr, orderPayload, queueEvent, str, uuidOf } from "./common.ts";
import type { OrderRow } from "./common.ts";
import { applyMerchandiseCredits } from "./edit-tax-transfers.ts";
import { hasManualDraftTax, quoteEditChanges, splitEditAdditions } from "./edit-tax-quote.ts";
import type { EditTaxLine } from "./edit-tax-quote.ts";
import { linePrice, pricesHoldTax } from "./imported-refunds.ts";
import { currentTotal, lineNetAt, netOf } from "./edit.ts";
import { absorbedByCuts } from "./paid-units-loader.ts";
import { moveEditedStock } from "./edit-stock.ts";
import type { StockCut } from "./edit-stock.ts";
import { requireStripeChargeCurrency } from "./payment-currency.ts";
import { perVariant } from "./stock.ts";
import { lineStates, refreshFulfillmentState } from "./state.ts";
import { minorAsNumber, negateMinor, subtractMinor, sumMinor } from "../money/money.ts";

export type SessionRow = typeof orderEditSessions.$inferSelect;

const refuse = (status: 400 | 404 | 409, field: (string | number)[] | null, message: string, code = status === 404 ? "NOT_FOUND" : "INVALID") =>
  new UserError(status, message, { field: field?.map(String) ?? null, code });

// ---- input (Shopify's field names; money is a MoneyInput {amount: "5.00", currencyCode}) -----------------------------------------------------------

/** A MoneyInput as minor units. The currency, when given, must be the order's. */
export function moneyInput(value: unknown, field: string, currency: string): bigint {
  const m = obj(value, field);
  if (m.currencyCode !== undefined && m.currencyCode !== currency) throw refuse(400, [field, "currencyCode"], `${field}.currencyCode must be ${currency}, the order's currency`);
  const raw = typeof m.amount === "number" ? String(m.amount) : m.amount;
  const digits = fractionDigits(currency);
  if (typeof raw !== "string" || !new RegExp(`^\\d{1,12}(\\.\\d{1,${Math.max(digits, 1)}})?$`).test(raw) || (digits === 0 && raw.includes(".") && !/^\d+\.0+$/.test(raw))) {
    throw refuse(400, [field, "amount"], `${field}.amount must be a decimal with at most ${digits} places`);
  }
  const [whole, frac = ""] = raw.split(".");
  return BigInt(whole + (digits === 0 ? "" : frac.padEnd(digits, "0").slice(0, digits)));
}

/** The variant as the caller named it: Shopify's ProductVariant gid (what the Admin API and the storefront show), or the variant's own UUID. */
export type VariantRef = { raw: string; uuid: string } | { raw: string; legacyId: bigint };
export function variantRef(value: unknown): VariantRef {
  const gidParts = typeof value === "string" ? parseGid(value) : null;
  if (gidParts) {
    if (gidParts.type !== "ProductVariant") throw refuse(400, ["variantId"], `variantId must be a ProductVariant gid, not a ${gidParts.type}`);
    return { raw: value as string, legacyId: BigInt(gidParts.id) };
  }
  if (typeof value !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) throw refuse(400, ["variantId"], "variantId must be a ProductVariant gid (gid://shopify/ProductVariant/…)");
  return { raw: value, uuid: value.toLowerCase() };
}
export type AddVariantInput = { variant: VariantRef; quantity: number; allowDuplicates: boolean };
export function addVariantInput(raw: unknown): AddVariantInput {
  const i = obj(raw, "body");
  return { variant: variantRef(i.variantId), quantity: int(i.quantity, "quantity", 1, 10_000), allowDuplicates: i.allowDuplicates === true };
}
export type AddCustomInput = { title: string; priceRaw: unknown; quantity: number; requiresShipping: boolean };
export function addCustomInput(raw: unknown): AddCustomInput {
  const i = obj(raw, "body");
  if (i.price === undefined) throw refuse(400, ["price"], "price is required");
  return { title: str(i.title, "title", 255), priceRaw: i.price, quantity: int(i.quantity, "quantity", 1, 10_000), requiresShipping: i.requiresShipping !== false };
}
export type SetQuantityInput = { quantity: number; restock: boolean };
export function setQuantityInput(raw: unknown): SetQuantityInput {
  const i = obj(raw, "body");
  return { quantity: int(i.quantity, "quantity", 0, 10_000), restock: i.restock !== false };
}
type DiscountValue = { fixedValue: unknown } | { basisPoints: number };
export type AddDiscountInput = DiscountValue & { description: string };
export type UpdateDiscountInput = DiscountValue & { description?: string };
function discountValue(d: Record<string, unknown>): DiscountValue {
  if ((d.fixedValue == null) === (d.percentValue == null)) throw refuse(400, ["discount"], "give exactly one of discount.fixedValue and discount.percentValue");
  if (d.percentValue != null) {
    if (typeof d.percentValue !== "number" || !(d.percentValue > 0) || d.percentValue > 100) throw refuse(400, ["discount", "percentValue"], "discount.percentValue must be more than 0 and at most 100");
    const basisPoints = Math.round(d.percentValue * 100);
    if (basisPoints === 0) throw refuse(400, ["discount", "percentValue"], "The discount must round to at least one basis point");
    return { basisPoints };
  }
  return { fixedValue: d.fixedValue };
}
export function addDiscountInput(raw: unknown): AddDiscountInput {
  const i = obj(raw, "body");
  const d = obj(i.discount ?? i, "discount");
  return { description: str(d.description, "discount.description", 255), ...discountValue(d) };
}
export function updateDiscountInput(raw: unknown): UpdateDiscountInput {
  const i = obj(raw, "body");
  const d = obj(i.discount ?? i, "discount");
  const description = optStr(d.description, "discount.description", 255);
  return description == null ? discountValue(d) : { description, ...discountValue(d) };
}
export type AddShippingLineInput = { title: string; priceRaw: unknown };
export function addShippingLineInput(raw: unknown): AddShippingLineInput {
  const i = obj(raw, "body");
  if (i.price === undefined) throw refuse(400, ["price"], "price is required");
  return { title: str(i.title, "title", 255), priceRaw: i.price };
}
export type UpdateShippingLineInput = { title?: string; priceRaw?: unknown };
export function updateShippingLineInput(raw: unknown): UpdateShippingLineInput {
  const i = obj(raw, "body");
  const title = i.title !== undefined ? str(i.title, "title", 255) : undefined;
  const priceRaw = i.price !== undefined ? i.price : undefined;
  if (title === undefined && priceRaw === undefined) throw refuse(400, ["body"], "give at least one of title or price");
  return { title, priceRaw };
}
export type CommitInput = { by: string; notifyCustomer: boolean; staffNote: string | null; collectBalance: "payment_link" | "later" };
export function commitInput(raw: unknown): CommitInput {
  const i = obj(raw, "body");
  if (i.notifyCustomer !== undefined && typeof i.notifyCustomer !== "boolean") throw refuse(400, ["notifyCustomer"], "notifyCustomer must be true or false");
  const collect = i.collectBalance ?? "later";
  if (collect !== "payment_link" && collect !== "later") throw refuse(400, ["collectBalance"], "collectBalance must be payment_link or later");
  return { by: str(i.by ?? "staff", "by", 200), notifyCustomer: i.notifyCustomer === true, staffNote: optStr(i.staffNote, "staffNote") ?? null, collectBalance: collect };
}
/** The terms a commit was approved on: what it was asked to settle, and the versions of the order and the edit it was asked about. */
export type ApprovedTerms = { balanceMinor: bigint; orderVersion: number; sessionVersion: number };
export function approvedTerms(raw: unknown): ApprovedTerms {
  const a = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  if (typeof a.balanceMinor !== "string" || !/^-?\d+$/.test(a.balanceMinor) || !Number.isInteger(a.orderVersion) || !Number.isInteger(a.sessionVersion)) {
    throw refuse(409, null, "this request carries no approved terms: ask for the commit again, and approve what it shows", "TERMS_CHANGED");
  }
  return { balanceMinor: BigInt(a.balanceMinor), orderVersion: a.orderVersion as number, sessionVersion: a.sessionVersion as number };
}
export const beginInput = (raw: unknown): { by: string } => ({ by: str(obj(raw ?? {}, "body").by ?? "staff", "by", 200) });

// ---- the calculation ----------------------------------------------------------------------------------------------------------------------------

export type CalculatedLine = EditTaxLine & {
  id: string; orderLineId: string | null; kind: StagedLine["kind"]; variantId: string | null; title: string; variantTitle: string; sku: string | null;
  listedUnitMinor?: bigint;
  unitPriceMinor: bigint; quantity: number; fromQuantity: number; requiresShipping: boolean; restock: boolean;
  /** Everything taken off the line: what it had when placed (for the quantity now staged) and what the staged discount takes. */
  discountMinor: bigint; editDiscountMinor: bigint; totalMinor: bigint; fromTotalMinor: bigint; discount: StagedDiscount | null;
};
/** Whether the tax of the staged lines is known: `none` (the shop does not calculate tax), `calculated`, or `pending` (the quote is missing, failed or older than the edit). */
export type TaxState = { status: "none" | "calculated" | "pending"; error: string | null; calculationId: string | null };
export type Calculation = {
  lines: CalculatedLine[];
  shippingLines: StagedShippingLine[];
  /** The order's total before this session, and after it. Shipping and tax reflect staged changes. */
  previousTotalMinor: bigint; totalMinor: bigint;
  /** The whole change to the total: the lines' (`lineDifferenceMinor`), shipping (`shippingDifferenceMinor`) and tax (`taxDifferenceMinor`). */
  differenceMinor: bigint; lineDifferenceMinor: bigint;
  previousShippingMinor: bigint; shippingMinor: bigint; shippingDifferenceMinor: bigint;
  /** The order's tax now, after the staged lines, and what the staged lines change in it. While the tax is pending the tax does not move. */
  previousTaxMinor: bigint; taxMinor: bigint; taxDifferenceMinor: bigint; tax: TaxState;
  /** What the customer has paid, net of refunds, and what is left: positive owed, negative refundable. */
  paidMinor: bigint; balanceMinor: bigint;
  subtotalMinor: bigint; discountMinor: bigint;
  engineVersion: string;
};

const UNIT = (l: { unitPriceMinor: string }) => BigInt(l.unitPriceMinor);
const sessionUnchanged = (lines: CalculatedLine[], shippingLines: readonly StagedShippingLine[]) =>
  lines.every((l) => l.orderLineId !== null && l.quantity === l.fromQuantity && l.totalMinor === l.fromTotalMinor)
  && shippingLines.every((s) => s.stagedStatus === "existing");

async function currentShippingLines(db: Queryable, order: OrderRow): Promise<StagedShippingLine[]> {
  const method = order.shippingMethod as { title?: string } | null | undefined;
  const list: StagedShippingLine[] = [];
  if (order.shippingMinor > 0n || method?.title) {
    list.push({
      id: placedShippingId(order.id),
      title: method?.title ?? "Shipping",
      priceMinor: m(order.shippingMinor),
      originalPriceMinor: m(order.shippingMinor),
      stagedStatus: "existing",
    });
  }
  const edits = await db.select({ shippingChanges: orderEdits.shippingChanges }).from(orderEdits)
    .where(and(eq(orderEdits.orgId, order.orgId), eq(orderEdits.orderId, order.id)))
    .orderBy(asc(orderEdits.createdAt), asc(orderEdits.id));
  for (const edit of edits) {
    for (const change of edit.shippingChanges ?? []) {
      if (change.op === "add_shipping") {
        list.push({
          id: change.shippingLineId,
          title: change.title,
          priceMinor: change.toPriceMinor ?? "0",
          originalPriceMinor: change.toPriceMinor ?? "0",
          stagedStatus: "existing",
        });
      } else if (change.op === "update_shipping") {
        const idx = list.findIndex((s) => s.id === change.shippingLineId);
        if (idx >= 0) {
          list[idx] = {
            ...list[idx],
            title: change.title,
            priceMinor: change.toPriceMinor ?? list[idx].priceMinor,
            originalPriceMinor: change.toPriceMinor ?? list[idx].originalPriceMinor,
            stagedStatus: "existing",
          };
        }
      } else if (change.op === "remove_shipping") {
        const idx = list.findIndex((s) => s.id === change.shippingLineId);
        if (idx >= 0) list.splice(idx, 1);
      }
    }
  }
  return list;
}

/** The staged lines priced: the engine allocates each staged discount, then the order's own discounts and the quantity changes settle the net. */
export async function calculate(db: Queryable, order: OrderRow, session: Pick<SessionRow, "lines" | "discounts" | "shippingLines" | "taxQuote" | "version">, now: Date): Promise<Calculation> {
  const states = await lineStates(db, order.orgId, order.id);
  const edits = await db.select({ priceDifferenceMinor: orderEdits.priceDifferenceMinor, shippingDifferenceMinor: orderEdits.shippingDifferenceMinor }).from(orderEdits).where(and(eq(orderEdits.orgId, order.orgId), eq(orderEdits.orderId, order.id)));
  const placed = new Map(states.map((s) => [s.line.id, s]));
  // Each staged line is its own product to the engine, so a discount on a line reaches that line only.
  const engineLines: EngineLine[] = session.lines.filter((l) => l.quantity > 0).map((l) => ({ id: l.id, productId: l.id, quantity: l.quantity, unitMinor: UNIT(l), requiresShipping: l.requiresShipping }));
  const engineDiscounts: EngineDiscount[] = session.discounts.filter((d) => engineLines.some((l) => l.id === d.lineId)).map((d) => ({
    id: d.id, title: d.description, method: "automatic", kind: d.kind === "percent" ? "percentage" : "fixed_amount", class: "product", appliesTo: "products", productIds: [d.lineId],
    combinesWith: { product: true, order: true, shipping: true }, ...(d.kind === "percent" ? { basisPoints: d.basisPoints } : { amountMinor: BigInt(d.amountMinor ?? "0"), currency: order.currency }),
  }));
  const priced = engineLines.length ? priceRequest({ currency: order.currency, now: toEngineTime(now), lines: engineLines, discounts: engineDiscounts, tax: { mode: "none" } }) : null;
  const allocated = new Map<string, bigint>();
  for (const l of priced?.lines ?? []) allocated.set(l.id, l.allocations.reduce((n, a) => n + a.amountMinor, 0n));

  let after = 0n;
  let before = 0n;
  let subtotal = 0n;
  let discount = 0n;
  const lines: CalculatedLine[] = session.lines.map((l) => {
    const state = l.orderLineId ? placed.get(l.orderLineId) : undefined;
    const unit = UNIT(l);
    const gross = unit * BigInt(l.quantity);
    // What the order's own discount (a code at checkout) took off the line, for this quantity.
    const placedDiscount = state ? state.line.discountMinor * BigInt(l.quantity) / BigInt(state.line.quantity) : 0n;
    const room = gross - placedDiscount;
    const editDiscount = l.quantity > 0 ? (allocated.get(l.id) ?? 0n) < room ? (allocated.get(l.id) ?? 0n) : room : 0n;
    const total = l.quantity > 0 ? room - editDiscount : 0n;
    const fromTotal = state && state.ordered > 0 ? lineNetAt(state.line, state.ordered) : 0n;
    after += total; before += fromTotal; subtotal += gross; discount += placedDiscount + editDiscount;
    return {
      id: l.id, orderLineId: l.orderLineId, kind: l.kind, variantId: l.variantId, productId: l.productId, ...(l.taxable === undefined ? {} : { taxable: l.taxable }), title: l.title, variantTitle: l.variantTitle, sku: l.sku, unitPriceMinor: unit, quantity: l.quantity,
      ...(state && pricesHoldTax(order) ? { listedUnitMinor: linePrice(order, state.line).unitMinor } : {}),
      fromQuantity: state?.ordered ?? 0, requiresShipping: l.requiresShipping, restock: l.restock, discountMinor: placedDiscount + editDiscount, editDiscountMinor: editDiscount, totalMinor: total,
      fromTotalMinor: fromTotal, fromTaxMinor: state?.line.editedTaxMinor ?? state?.line.taxMinor ?? 0n, taxReference: state?.line.taxReference ?? null, sourceEditId: state?.line.addedByEditId ?? null, taxRecoveryState: state?.line.taxRecoveryState, discount: session.discounts.find((d) => d.lineId === l.id) ?? null,
    };
  });
  const shippingLines = session.shippingLines ?? [];
  const previousShippingMinor = sumMinor([order.shippingMinor, ...edits.map((e) => e.shippingDifferenceMinor)]);
  let shippingDeltaGross = 0n;
  for (const s of shippingLines) {
    const from = s.originalPriceMinor !== null ? BigInt(s.originalPriceMinor) : 0n;
    const to = s.stagedStatus === "removed" ? 0n : BigInt(s.priceMinor);
    shippingDeltaGross = sumMinor([shippingDeltaGross, subtractMinor(to, from)]);
  }
  const previousTaxMinor = await currentOrderTax(db, order);
  const { tax, taxMinor } = await taxOf(db, order, session, previousTaxMinor, sessionUnchanged(lines, shippingLines));
  const taxDifferenceMinor = subtractMinor(taxMinor, previousTaxMinor);
  const includedLines = order.taxesIncluded && tax.status === "calculated"
    ? sumMinor(lines.filter(line => !line.orderLineId).map(line => BigInt(session.taxQuote?.lineTaxes?.[line.id] ?? 0n))) : 0n;
  const includedShipping = order.taxesIncluded && tax.status === "calculated" && shippingDeltaGross > 0n
    ? BigInt(session.taxQuote?.shippingTaxMinor ?? 0n) : 0n;
  const lineDifferenceMinor = subtractMinor(after, before, includedLines);
  const shippingDifferenceMinor = subtractMinor(shippingDeltaGross, includedShipping);
  const shippingMinor = sumMinor([previousShippingMinor, shippingDifferenceMinor]);
  const differenceMinor = sumMinor([lineDifferenceMinor, shippingDifferenceMinor, taxDifferenceMinor]);
  const previousTotalMinor = currentTotal(order, edits);
  const totalMinor = previousTotalMinor + differenceMinor;
  const paidMinor = order.capturedMinor - order.refundedMinor;
  return {
    lines, shippingLines, previousTotalMinor, totalMinor, differenceMinor, lineDifferenceMinor, previousShippingMinor, shippingMinor, shippingDifferenceMinor,
    previousTaxMinor, taxMinor, taxDifferenceMinor, tax, paidMinor, balanceMinor: await balanceAtTotal(db, order, totalMinor),
    subtotalMinor: subtractMinor(subtotal, includedLines), discountMinor: discount, engineVersion: priced?.engineVersion ?? "none",
  };
}

const PENDING_MESSAGE = "the tax for the staged lines has not been calculated";

/** The tax of the staged lines, read from the quote kept on the session. An edit that changes nothing keeps the order's tax as it is (no quote is needed). */
async function taxOf(db: Queryable, order: OrderRow, session: Pick<SessionRow, "taxQuote" | "version">, currentTax: bigint, untouched: boolean): Promise<{ tax: TaxState; taxMinor: bigint }> {
  const mode = await shopTaxMode(db, order.orgId);
  if (untouched) return { tax: { status: mode === "none" ? "none" : "calculated", error: null, calculationId: null }, taxMinor: currentTax };
  const manual = mode === "none" && hasManualDraftTax(order);
  try { if (!manual) assertRecalculable(mode, order); } catch (error) {
    if (error instanceof TaxError) return { tax: { status: "pending", error: error.message, calculationId: null }, taxMinor: currentTax };
    throw error;
  }
  if (mode === "none" && !manual) return { tax: { status: "none", error: null, calculationId: null }, taxMinor: currentTax };
  const quote = session.taxQuote;
  if (!quote || !quote.lineTaxes || quote.forVersion !== session.version || quote.forOrderVersion !== order.version) return { tax: { status: "pending", error: quote?.error ?? PENDING_MESSAGE, calculationId: null }, taxMinor: currentTax };
  // A session opened before gross edit sales may still contain a net quote with reduced credit amounts.
  if (quote.calculationId && quote.collectionCalculationId !== quote.calculationId && Object.keys(quote.credits ?? {}).length) {
    return { tax: { status: "pending", error: PENDING_MESSAGE, calculationId: null }, taxMinor: currentTax };
  }
  if (quote.error) return { tax: { status: "pending", error: quote.error, calculationId: null }, taxMinor: currentTax };
  return { tax: { status: manual ? "none" : "calculated", error: null, calculationId: quote.calculationId }, taxMinor: BigInt(quote.taxMinor) };
}

/**
 * Asks Stripe Tax for the tax on the staged changes and keeps the answer on the session, for the version of the session and of the order it was
 * asked about (the session's own version is not bumped, so the quote does not make itself stale). Never throws for a tax problem: a quote that cannot be
 * made is kept as its reason, and the session shows the tax as pending until `recalculate-tax` or another change makes one. Called after the staged change's
 * transaction, with no transaction open.
 */
export async function quoteSession(db: Queryable, stripe: StripePort | undefined, orgId: string, id: string, now: Date): Promise<void> {
  const { order, session } = await getSession(db, orgId, id);
  if (session.status !== "open") return;
  const calc = await calculate(db, order, session, now);
  const mode = await shopTaxMode(db, orgId);
  if ((mode === "none" && !hasManualDraftTax(order)) || sessionUnchanged(calc.lines, calc.shippingLines)) {
    if (session.taxQuote) await clearQuote(db, orgId, session);
    return;
  }
  const forVersion = session.version;
  let shippingDeltaGross = 0n;
  for (const s of calc.shippingLines) {
    const from = s.originalPriceMinor !== null ? BigInt(s.originalPriceMinor) : 0n;
    const to = s.stagedStatus === "removed" ? 0n : BigInt(s.priceMinor);
    shippingDeltaGross = sumMinor([shippingDeltaGross, subtractMinor(to, from)]);
  }
  let quote: SessionTaxQuote;
  try {
    const { taxDifferenceMinor, ...quoted } = await quoteEditChanges(db, stripe, order, calc.lines, `edit-${session.id}`, shippingDeltaGross);
    quote = { ...quoted, forVersion, forOrderVersion: order.version, taxMinor: sumMinor([calc.previousTaxMinor, taxDifferenceMinor]).toString() };
  } catch (error) {
    if (!(error instanceof TaxError)) throw error;
    quote = { forVersion, forOrderVersion: order.version, taxMinor: "0", calculationId: null, error: error.message };
  }
  await db.update(orderEditSessions).set({ taxQuote: quote }).where(and(eq(orderEditSessions.orgId, orgId), eq(orderEditSessions.id, id), eq(orderEditSessions.version, forVersion), eq(orderEditSessions.status, "open")));
}
const clearQuote = (db: Queryable, orgId: string, session: Pick<SessionRow, "id" | "version">) =>
  db.update(orderEditSessions).set({ taxQuote: null }).where(and(eq(orderEditSessions.orgId, orgId), eq(orderEditSessions.id, session.id), eq(orderEditSessions.version, session.version)));

const m = (n: bigint) => n.toString();

/** The session as the API shows it: Shopify's CalculatedOrder. Money is minor units as strings. */
export async function sessionView(db: Queryable, order: OrderRow, session: SessionRow, now = new Date()) {
  const calc = session.status === "open" ? await calculate(db, order, session, now) : null;
  return {
    id: session.id, gid: gid("CalculatedOrder", session.id), orderId: order.id, orderNumber: order.number, status: session.status, by: session.actor, currency: order.currency,
    version: session.version, committedEditId: session.committedEditId,
    ...(calc ? {
      lines: calc.lines.map((l) => ({
        id: l.id, orderLineId: l.orderLineId, kind: l.kind, variantId: l.variantId, title: l.title, variantTitle: l.variantTitle, sku: l.sku, quantity: l.quantity, fromQuantity: l.fromQuantity,
        ...(l.listedUnitMinor === undefined ? {} : { listedUnitMinor: m(l.listedUnitMinor) }),
        unitPriceMinor: m(l.unitPriceMinor), discountMinor: m(l.discountMinor), totalMinor: m(l.totalMinor), requiresShipping: l.requiresShipping, restock: l.restock,
        discount: l.discount && { ...(l.discount.carried ? { carried: true } : {}), id: l.discount.id, description: l.discount.description, kind: l.discount.kind, ...(l.discount.kind === "percent" ? { percentValue: (l.discount.basisPoints ?? 0) / 100 } : { amountMinor: l.discount.amountMinor }) },
      })),
      shippingLines: calc.shippingLines.map((s) => ({
        id: s.id, title: s.title, priceMinor: s.priceMinor, originalPriceMinor: s.originalPriceMinor, stagedStatus: s.stagedStatus,
      })),
      totals: {
        // Existing rows store net merchandise. A newly staged item already includes its tax.
        ...(pricesHoldTax(order) && calc.tax.status !== "pending" ? {
          listedSubtotalMinor: m(sumMinor(calc.lines.map(line => {
            if (!line.orderLineId) return line.totalMinor;
            const tax = session.taxQuote?.forVersion === session.version ? session.taxQuote.lineTaxes?.[line.id] : undefined;
            return sumMinor([line.totalMinor, BigInt(tax ?? line.fromTaxMinor)]);
          }))),
        } : {}),
        subtotalMinor: m(calc.subtotalMinor), discountMinor: m(calc.discountMinor), shippingMinor: m(calc.shippingMinor),
        previousShippingMinor: m(calc.previousShippingMinor), shippingDifferenceMinor: m(calc.shippingDifferenceMinor),
        taxMinor: m(calc.taxMinor), totalMinor: m(calc.totalMinor),
        previousTaxMinor: m(calc.previousTaxMinor), taxDifferenceMinor: m(calc.taxDifferenceMinor), lineDifferenceMinor: m(calc.lineDifferenceMinor),
        previousTotalMinor: m(calc.previousTotalMinor), differenceMinor: m(calc.differenceMinor), paidMinor: m(calc.paidMinor), balanceMinor: m(calc.balanceMinor),
      },
      tax: calc.tax,
      balance: balanceOf(calc.balanceMinor),
    } : {}),
  };
}

/** What to do about a balance: collect it, refund it, or nothing. */
export const balanceOf = (balanceMinor: bigint) => ({
  kind: balanceMinor > 0n ? "owed" : balanceMinor < 0n ? "refundable" : "settled" as "owed" | "refundable" | "settled",
  amountMinor: m(balanceMinor < 0n ? -balanceMinor : balanceMinor),
});

// ---- the session's life ---------------------------------------------------------------------------------------------------------------------------

async function lockSession(tx: Tx, orgId: string, id: string): Promise<{ order: OrderRow; session: SessionRow; lockedAt: Date }> {
  const [found] = await tx.select({ orderId: orderEditSessions.orderId }).from(orderEditSessions).where(and(eq(orderEditSessions.orgId, orgId), eq(orderEditSessions.id, id)));
  if (!found) throw refuse(404, ["id"], "order edit session not found");
  // Lock order: the order first, as every writer of an order does, then its session.
  const [orderRow] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, found.orderId))).for("update");
  // The moment this transaction took the order's lock, by the database clock: before it waits for anything else.
  const lockedAt = await databaseTime(tx);
  const [session] = await tx.select().from(orderEditSessions).where(and(eq(orderEditSessions.orgId, orgId), eq(orderEditSessions.id, id))).for("update");
  return { order: orderRow, session, lockedAt };
}
async function lockOpenSession(tx: Tx, orgId: string, id: string) {
  const locked = await lockSession(tx, orgId, id);
  if (locked.session.status !== "open") throw refuse(409, ["id"], `this edit was already ${locked.session.status}`);
  return locked;
}

async function save(tx: Tx, order: OrderRow, session: SessionRow, patch: Partial<Pick<SessionRow, "lines" | "discounts" | "shippingLines">>, now: Date) {
  const [row] = await tx.update(orderEditSessions).set({ ...patch, updatedAt: now, version: sql`${orderEditSessions.version} + 1` })
    .where(and(eq(orderEditSessions.orgId, order.orgId), eq(orderEditSessions.id, session.id))).returning();
  return { order, session: row };
}

export const getSession = async (db: Queryable, orgId: string, id: string) => {
  const [session] = await db.select().from(orderEditSessions).where(and(eq(orderEditSessions.orgId, orgId), eq(orderEditSessions.id, id)));
  if (!session) throw refuse(404, ["id"], "order edit session not found");
  const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, session.orderId)));
  return { order, session };
};

/** An order whose tax cannot be recalculated at all (the shop no longer calculates tax, or its prices include tax) is not edited: the edit would price the lines at the old tax. */
async function assertTaxEditable(tx: Queryable, order: OrderRow): Promise<void> {
  const mode = await shopTaxMode(tx, order.orgId);
  if (mode === "none" && hasManualDraftTax(order)) return;
  try { assertRecalculable(mode, order); } catch (error) {
    if (error instanceof TaxError) throw refuse(409, null, error.message, "TAX_RECALCULATION_REQUIRED");
    throw error;
  }
}

/** The fence (orders/fence.ts): no edit once an item refund or a return is open on the order. Asked at begin and again at commit, under the order lock. */
async function assertNotFenced(tx: Tx, order: OrderRow): Promise<void> {
  const refusal = await fenceRefusal(tx, order, "edit");
  if (refusal) throw refuse(409, null, refusal, "EDIT_FENCED");
}

/** A commit needs the tax of the staged lines. While it is pending the commit is refused, and says how to get it. */
export function assertTaxCalculated(calc: Pick<Calculation, "tax">): void {
  if (calc.tax.status === "pending") throw refuse(409, null, `${calc.tax.error ?? PENDING_MESSAGE}: recalculate the tax for this edit, then commit it`, "TAX_RECALCULATION_REQUIRED");
}

/** Approval covers the signed balance including tax and the exact versions rechecked under the commit lock. */
export async function editCommitTerms(db: Queryable, order: OrderRow, session: SessionRow) {
  const calc = session.status === "open" ? await calculate(db, order, session, new Date()) : null;
  if (calc) assertTaxCalculated(calc);
  const balance = calc?.balanceMinor ?? 0n;
  return {
    balanceMinor: minorAsNumber(balance < 0n ? negateMinor(balance) : balance),
    approved: { balanceMinor: balance.toString(), orderVersion: order.version, sessionVersion: session.version },
  };
}

/** orderEditBegin. One open session per order. */
export async function beginSession(tx: Tx, orgId: string, ref: string, by: string, now: Date) {
  const order = await lockOrder(tx, orgId, ref);
  if (order.status === "cancelled") throw refuse(409, null, `order #${order.number} is cancelled`);
  await assertNotFenced(tx, order);
  await assertTaxEditable(tx, order);
  await balanceAtTotal(tx, order, order.totalMinor); // an order whose money timeline cannot be read (edit-balance.ts) opens no session
  if (order.holdReason !== null && order.holdResolution === null) throw refuse(409, null, `order #${order.number} is on hold: a person must end the hold first`);
  const [open] = await tx.select({ id: orderEditSessions.id, actor: orderEditSessions.actor }).from(orderEditSessions)
    .where(and(eq(orderEditSessions.orgId, orgId), eq(orderEditSessions.orderId, order.id), eq(orderEditSessions.status, "open")));
  if (open) throw refuse(409, null, `order #${order.number} is already being edited by ${open.actor}; commit or discard that edit first`);
  const states = await lineStates(tx, orgId, order.id);
  const lines: StagedLine[] = states.filter((s) => s.ordered > 0).map((s) => ({
    id: s.line.id, orderLineId: s.line.id, kind: "existing", variantId: s.line.variantId, productId: s.line.productId, title: s.line.productTitle, variantTitle: s.line.variantTitle, sku: s.line.sku,
    unitPriceMinor: m(s.line.unitPriceMinor), quantity: s.ordered, requiresShipping: s.line.requiresShipping, restock: true,
  }));
  // A discount an earlier edit gave a line shows as a staged discount, so beginning an edit does not change the order's total.
  const discounts: StagedDiscount[] = states.filter((s) => s.ordered > 0 && s.line.editDiscountMinor > 0n)
    .map((s) => ({ id: randomUUIDv7(), lineId: s.line.id, description: "Order edit discount", carried: true, kind: "fixed", amountMinor: m(s.line.editDiscountMinor) }));
  const shippingLines = await currentShippingLines(tx, order);
  const [session] = await tx.insert(orderEditSessions).values({ orgId, id: randomUUIDv7(), orderId: order.id, actor: by, baseVersion: order.version, lines, discounts, shippingLines, createdAt: now, updatedAt: now }).returning();
  return { order, session };
}

/** orderEditAddVariant. A variant already staged is refused unless allowDuplicates (Shopify's rule). */
export async function addVariant(tx: Tx, orgId: string, id: string, input: AddVariantInput, now: Date) {
  const { order, session } = await lockOpenSession(tx, orgId, id);
  const [variant] = await tx.select({
    id: variants.id, productId: variants.productId, title: variants.title, sku: variants.sku, priceMinor: variants.priceMinor, currency: variants.currency, taxable: variants.taxable, requiresShipping: variants.requiresShipping, productTitle: products.title,
  }).from(variants).innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId))).where(and(eq(variants.orgId, orgId), "uuid" in input.variant ? eq(variants.id, input.variant.uuid) : eq(variants.legacyId, input.variant.legacyId)));
  if (!variant) throw refuse(404, ["variantId"], `variant ${input.variant.raw} not found`);
  // Priced in the order's market and currency, at the rate the order froze (MQ6: MKT x ORD).
  const unitPriceMinor = await orderEditUnitPrice(tx, order, variant);
  if (unitPriceMinor === null) throw refuse(409, ["variantId"], `the variant is priced in ${variant.currency}, the order is in ${order.currency}`);
  if (!input.allowDuplicates && session.lines.some((l) => l.variantId === variant.id && l.quantity > 0)) throw refuse(409, ["variantId"], "the variant is already on the order; set its quantity, or pass allowDuplicates", "INVALID");
  const line: StagedLine = {
    id: randomUUIDv7(), orderLineId: null, kind: "variant", variantId: variant.id, productId: variant.productId, title: variant.productTitle, variantTitle: variant.title, sku: variant.sku,
    unitPriceMinor: m(unitPriceMinor), quantity: input.quantity, taxable: variant.taxable, requiresShipping: variant.requiresShipping, restock: true,
  };
  const saved = await save(tx, order, session, { lines: [...session.lines, line] }, now);
  return { ...saved, lineId: line.id };
}

/** orderEditAddCustomItem. A custom item holds no stock. */
export async function addCustomItem(tx: Tx, orgId: string, id: string, input: AddCustomInput, now: Date) {
  const { order, session } = await lockOpenSession(tx, orgId, id);
  const price = moneyInput(input.priceRaw, "price", order.currency);
  const line: StagedLine = {
    id: randomUUIDv7(), orderLineId: null, kind: "custom", variantId: null, productId: null, title: input.title, variantTitle: "", sku: null,
    unitPriceMinor: m(price), quantity: input.quantity, requiresShipping: input.requiresShipping, restock: true,
  };
  const saved = await save(tx, order, session, { lines: [...session.lines, line] }, now);
  return { ...saved, lineId: line.id };
}

/** orderEditSetQuantity. 0 removes the line. A line cannot go below what has shipped. */
export async function setQuantity(tx: Tx, orgId: string, id: string, lineId: string, input: SetQuantityInput, now: Date) {
  const { order, session } = await lockOpenSession(tx, orgId, id);
  const line = session.lines.find((l) => l.id === lineId);
  if (!line) throw refuse(404, ["lineItemId"], `line ${lineId} is not on this edit`);
  if (line.orderLineId) {
    const state = (await lineStates(tx, orgId, order.id)).find((s) => s.line.id === line.orderLineId);
    if (state && input.quantity < state.fulfilled) throw refuse(409, ["quantity"], `${state.fulfilled} of "${line.title}" has shipped; cancel its fulfilment before taking it below that`);
    // Units a refund already cancelled (and released from stock) cannot be taken off again (edit.ts does the same).
    if (state && input.quantity < state.fulfilled + state.cancelledByRefund) throw refuse(409, ["quantity"], `${state.cancelledByRefund} of "${line.title}" was already cancelled by a refund; cannot take quantity below ${state.fulfilled + state.cancelledByRefund}`);
    if (state && input.quantity < state.ordered) await protectReturnCredits(tx, orgId, order.id, [{ line: state.line, quantity: input.quantity }]);
  }
  const lines = session.lines.map((l) => (l.id === lineId ? { ...l, quantity: input.quantity, restock: input.restock } : l));
  // A line taken to zero loses its discount: there is nothing left to discount.
  const discounts = input.quantity === 0 ? session.discounts.filter((d) => d.lineId !== lineId) : session.discounts;
  return save(tx, order, session, { lines, discounts }, now);
}

function stagedDiscount(id: string, lineId: string, input: AddDiscountInput, currency: string): StagedDiscount {
  if ("basisPoints" in input) {
    return { id, lineId, description: input.description, kind: "percent", basisPoints: input.basisPoints };
  }
  const amount = moneyInput(input.fixedValue, "discount.fixedValue", currency);
  if (amount <= 0n) throw refuse(400, ["discount", "fixedValue", "amount"], "The discount must be greater than zero");
  return { id, lineId, description: input.description, kind: "fixed", amountMinor: m(amount) };
}

/** orderEditAddLineItemDiscount. One discount per line. */
export async function addLineDiscount(tx: Tx, orgId: string, id: string, lineId: string, input: AddDiscountInput, now: Date) {
  const { order, session } = await lockOpenSession(tx, orgId, id);
  const line = session.lines.find((l) => l.id === lineId);
  if (!line || line.quantity === 0) throw refuse(404, ["lineItemId"], `line ${lineId} is not on this edit`);
  if (session.discounts.some((d) => d.lineId === lineId)) throw refuse(409, ["lineItemId"], "the line already has a discount; update it or remove it first");
  const discount = stagedDiscount(randomUUIDv7(), lineId, input, order.currency);
  const saved = await save(tx, order, session, { discounts: [...session.discounts, discount] }, now);
  return { ...saved, discountId: discount.id };
}

/** orderEditUpdateDiscount. Rebuild the value under the edit lock, keeping the application and its line. */
export async function updateDiscount(tx: Tx, orgId: string, id: string, discountId: string, input: UpdateDiscountInput, now: Date) {
  const { order, session } = await lockOpenSession(tx, orgId, id);
  const current = session.discounts.find((d) => d.id === discountId);
  if (!current) throw refuse(404, ["discountApplicationId"], `discount ${discountId} is not on this edit`);
  const discount = stagedDiscount(current.id, current.lineId, { ...input, description: input.description ?? current.description }, order.currency);
  const discounts = session.discounts.map((d) => d.id === discountId ? discount : d);
  const saved = await save(tx, order, session, { discounts }, now);
  return { ...saved, discountId };
}

/** orderEditRemoveDiscount. */
export async function removeDiscount(tx: Tx, orgId: string, id: string, discountId: string, now: Date) {
  const { order, session } = await lockOpenSession(tx, orgId, id);
  if (!session.discounts.some((d) => d.id === discountId)) throw refuse(404, ["discountApplicationId"], `discount ${discountId} is not on this edit`);
  return save(tx, order, session, { discounts: session.discounts.filter((d) => d.id !== discountId) }, now);
}

/** orderEditAddShippingLine. Adds a staged shipping fee line to the edit session. */
export async function addShippingLine(tx: Tx, orgId: string, id: string, input: AddShippingLineInput, now: Date) {
  const { order, session } = await lockOpenSession(tx, orgId, id);
  const price = moneyInput(input.priceRaw, "price", order.currency);
  const shippingLine: StagedShippingLine = {
    id: randomUUIDv7(),
    title: input.title,
    priceMinor: m(price),
    originalPriceMinor: null,
    stagedStatus: "added",
  };
  const saved = await save(tx, order, session, { shippingLines: [...(session.shippingLines ?? []), shippingLine] }, now);
  return { ...saved, shippingLineId: shippingLine.id };
}

/** orderEditUpdateShippingLine. Updates a staged shipping line's title and/or price. */
export async function updateShippingLine(tx: Tx, orgId: string, id: string, shippingLineId: string, input: UpdateShippingLineInput, now: Date, addedOnly = false) {
  const { order, session } = await lockOpenSession(tx, orgId, id);
  const current = (session.shippingLines ?? []).find((s) => s.id === shippingLineId && s.stagedStatus !== "removed");
  if (!current) throw refuse(404, ["shippingLineId"], `shipping line ${shippingLineId} is not on this edit`);
  if (addedOnly && current.stagedStatus !== "added") {
    throw refuse(400, ["shippingLineId"], "Only shipping lines added in this edit can be updated");
  }
  const nextPrice = input.priceRaw !== undefined ? m(moneyInput(input.priceRaw, "price", order.currency)) : current.priceMinor;
  const nextTitle = input.title ?? current.title;
  const nextStatus = current.stagedStatus === "added" ? "added" as const : "updated" as const;
  const shippingLines = (session.shippingLines ?? []).map((s) =>
    s.id === shippingLineId ? { ...s, title: nextTitle, priceMinor: nextPrice, stagedStatus: nextStatus } : s,
  );
  return save(tx, order, session, { shippingLines }, now);
}

/** orderEditRemoveShippingLine. Removes an existing or added shipping line from the edit session. */
export async function removeShippingLine(tx: Tx, orgId: string, id: string, shippingLineId: string, now: Date) {
  const { order, session } = await lockOpenSession(tx, orgId, id);
  const current = (session.shippingLines ?? []).find((s) => s.id === shippingLineId && s.stagedStatus !== "removed");
  if (!current) throw refuse(404, ["shippingLineId"], `shipping line ${shippingLineId} is not on this edit`);
  const shippingLines = current.stagedStatus === "added"
    ? (session.shippingLines ?? []).filter((s) => s.id !== shippingLineId)
    : (session.shippingLines ?? []).map((s) => (s.id === shippingLineId ? { ...s, priceMinor: "0", stagedStatus: "removed" as const } : s));
  return save(tx, order, session, { shippingLines }, now);
}

/** Closes a session without changing the order. */
export async function discardSession(tx: Tx, orgId: string, id: string, now: Date) {
  const { order, session } = await lockOpenSession(tx, orgId, id);
  const [row] = await tx.update(orderEditSessions).set({ status: "discarded", updatedAt: now, version: sql`${orderEditSessions.version} + 1` })
    .where(and(eq(orderEditSessions.orgId, orgId), eq(orderEditSessions.id, session.id))).returning();
  return { order, session: row };
}

/** orderEditCommit. The calculation is run again against the order as it is now, so what is written is what was last shown, or a refusal. */
export async function commitSession(tx: Tx, orgId: string, id: string, input: CommitInput, now: Date, approved: ApprovedTerms) {
  // The edit takes its place in the order's money timeline at the moment it took the order's lock (`lockedAt`, the database clock), as a Base ask is
  // stamped by the same clock (governance/base.ts): an ask that began after that moment is after the edit, whatever the edit does while it holds the lock.
  const { order, session, lockedAt } = await lockOpenSession(tx, orgId, id);
  if (order.version !== approved.orderVersion || session.version !== approved.sessionVersion) {
    throw refuse(409, null, `order #${order.number} or its edit changed after this commit was approved: ask for the commit again, and approve what it now shows`, "TERMS_CHANGED");
  }
  if (order.status === "cancelled") throw refuse(409, null, `order #${order.number} is cancelled`);
  await assertNotFenced(tx, order);
  await assertTaxEditable(tx, order);
  if (order.holdReason !== null && order.holdResolution === null) throw refuse(409, null, `order #${order.number} is on hold: a person must end the hold first`);
  const calc = await calculate(tx, order, session, now);
  assertTaxCalculated(calc);
  if (calc.balanceMinor !== approved.balanceMinor) {
    throw refuse(409, null, `the commit now settles ${calc.balanceMinor} (minor units), not the ${approved.balanceMinor} that was approved: ask for the commit again`, "TERMS_CHANGED");
  }
  if (input.collectBalance === "payment_link" && calc.balanceMinor > 0n) requireStripeChargeCurrency(order.currency);
  const states = new Map((await lineStates(tx, orgId, order.id)).map((s) => [s.line.id, s]));
  const editId = uuidV7At(lockedAt);
  const changes: OrderEditChange[] = [];
  const stock: { variantId: string | null; quantity: number; components?: OrderLineComponent[]; restock: boolean }[] = [];
  const quotedAdditions: (typeof orderLines.$inferInsert)[] = [];
  const edited: { id: string; quantity: number; editDiscountMinor: bigint; taxMinor: bigint }[] = [];
  const cuts: (StockCut & { cutUnits: number; cutMinor: bigint })[] = []; // the stock side (edit-stock.ts) and the paid-units side (paid-units.ts) of each cut
  const titleOf = (l: CalculatedLine) => `${l.title}${l.variantTitle && l.variantTitle !== "Default Title" ? ` / ${l.variantTitle}` : ""}`;

  for (const l of calc.lines) {
    if (l.orderLineId) {
      const state = states.get(l.orderLineId);
      if (!state) throw refuse(409, null, `line "${l.title}" is no longer on the order`);
      if (state.ordered !== l.fromQuantity) throw refuse(409, null, `line "${l.title}" changed since the edit began`);
      if (l.quantity < state.fulfilled) throw refuse(409, ["quantity"], `${state.fulfilled} of "${l.title}" has shipped; cancel its fulfilment before taking it below that`);
      if (l.quantity < state.fulfilled + state.cancelledByRefund) throw refuse(409, ["quantity"], `${state.cancelledByRefund} of "${l.title}" was already cancelled by a refund; cannot take quantity below ${state.fulfilled + state.cancelledByRefund}`);
      const same = l.quantity === state.ordered;
      if (same && l.editDiscountMinor === state.line.editDiscountMinor) continue;
      edited.push({ id: state.line.id, quantity: l.quantity, editDiscountMinor: l.editDiscountMinor, taxMinor: BigInt(session.taxQuote?.lineTaxes?.[l.id] ?? l.fromTaxMinor) });
      if (!same) {
        if (l.quantity < state.ordered) cuts.push({ lineId: state.line.id, units: state.ordered - l.quantity, variantId: state.line.variantId, components: state.line.components, restock: l.restock, cutUnits: state.ordered - l.quantity, cutMinor: l.fromTotalMinor - l.totalMinor });
        stock.push({ variantId: state.line.variantId, quantity: l.quantity - state.ordered, components: state.line.components, restock: l.restock });
        changes.push({ op: l.quantity === 0 ? "remove" : "set_quantity", lineId: l.id, variantId: l.variantId, title: titleOf(l), fromQuantity: state.ordered, toQuantity: l.quantity, unitPriceMinor: m(l.unitPriceMinor) });
      } else {
        changes.push({ op: "set_quantity", lineId: l.id, variantId: l.variantId, title: titleOf(l), fromQuantity: state.ordered, toQuantity: l.quantity, unitPriceMinor: m(l.unitPriceMinor) });
      }
    } else if (l.quantity > 0) {
      const components = l.variantId ? (await bundleParts(tx, orgId, [l.variantId])).get(l.variantId) ?? [] : [];
      const staged = session.lines.find((s) => s.id === l.id)!;
      quotedAdditions.push({
        orgId, id: l.id, orderId: order.id, variantId: l.variantId, productId: staged.productId, productTitle: l.title, variantTitle: l.variantTitle, sku: l.sku, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor,
        // The discount is the edit's, not the order's as placed: stored as an edit discount, a later session restores it as a staged discount staff can remove.
        discountMinor: 0n, taxRecoveryState: "known", taxMinor: BigInt(session.taxQuote?.lineTaxes?.[l.id] ?? 0n), taxReference: session.taxQuote?.calculationId ? l.id : null, editDiscountMinor: l.editDiscountMinor, requiresShipping: l.requiresShipping, addedByEditId: editId, components,
      });
      stock.push({ variantId: l.variantId, quantity: l.quantity, components, restock: true });
      changes.push({ op: "add", lineId: l.id, variantId: l.variantId, title: titleOf(l), fromQuantity: 0, toQuantity: l.quantity, unitPriceMinor: m(l.unitPriceMinor) });
    }
  }
  for (const change of changes) {
    const credit = session.taxQuote?.credits?.[change.lineId];
    if (credit) change.taxCredit = credit;
    const l = calc.lines.find(line => line.id === change.lineId)!;
    const taxChange = subtractMinor(BigInt(session.taxQuote?.lineTaxes?.[l.id] ?? l.fromTaxMinor), l.fromTaxMinor);
    change.grossMinor = sumMinor([subtractMinor(l.totalMinor, l.fromTotalMinor), taxChange]).toString();
    change.taxChangeMinor = taxChange.toString();
  }
  const additions = order.taxesIncluded ? splitEditAdditions(quotedAdditions, changes) : quotedAdditions;
  const shippingChanges: OrderEditShippingChange[] = [];
  for (const s of calc.shippingLines) {
    if (s.stagedStatus === "added") {
      shippingChanges.push({ op: "add_shipping", shippingLineId: s.id, title: s.title, fromPriceMinor: null, toPriceMinor: s.priceMinor });
    } else if (s.stagedStatus === "updated") {
      shippingChanges.push({ op: "update_shipping", shippingLineId: s.id, title: s.title, fromPriceMinor: s.originalPriceMinor, toPriceMinor: s.priceMinor });
    } else if (s.stagedStatus === "removed") {
      shippingChanges.push({ op: "remove_shipping", shippingLineId: s.id, title: s.title, fromPriceMinor: s.originalPriceMinor, toPriceMinor: null });
    }
  }
  if (!changes.length && !shippingChanges.length) throw refuse(400, null, "the edit changes nothing");

  await protectReturnCredits(tx, orgId, order.id, edited.map(e => {
    const line = states.get(e.id)!.line;
    return { line, quantity: e.quantity, net: subtractMinor(netOf(line, e.quantity), e.editDiscountMinor), tax: e.taxMinor };
  }));

  const balanceMinor = calc.balanceMinor;
  // A cut that takes units off a line a refund had already paid back says so (orders/paid-units.ts), so those units are not paid back a second time.
  const absorbed = await absorbedByCuts(tx, order, cuts);
  for (const c of changes) if (absorbed.has(c.lineId) && c.toQuantity < c.fromQuantity) c.absorbed = absorbed.get(c.lineId);
  const [edit] = await tx.insert(orderEdits).values({
    orgId, id: editId, orderId: order.id, actor: input.by, note: input.staffNote, changes,
    priceDifferenceMinor: calc.differenceMinor, shippingDifferenceMinor: calc.shippingDifferenceMinor, shippingChanges, createdAt: now,
    sessionId: session.id, notifyCustomer: input.notifyCustomer, balanceMinor, taxDifferenceMinor: calc.taxDifferenceMinor, taxCalculationId: calc.tax.calculationId,
    allocatedPaidMinor: 0n,
    taxCollectionCalculationId: session.taxQuote?.collectionCalculationId,
  }).returning();
  await applyMerchandiseCredits(tx, order, edit);
  if (additions.length) await tx.insert(orderLines).values(additions);
  for (const e of edited) await tx.update(orderLines).set({ editedQuantity: e.quantity, editedTaxMinor: e.taxMinor, editDiscountMinor: e.quantity === 0 ? 0n : e.editDiscountMinor }).where(and(eq(orderLines.orgId, orgId), eq(orderLines.id, e.id)));

  // Stock follows the quantities, at the fulfilment orders' locations (edit-stock.ts). Units taken off and not restocked leave the shelf with the order
  // (a correction), the others go back on sale.
  await moveEditedStock(tx, orgId, order, editId, {
    keep: perVariant(stock.filter((s) => s.quantity > 0 || s.restock)),
    writeOff: perVariant(stock.filter((s) => s.quantity < 0 && !s.restock)),
    cuts,
  });

  await tx.update(orders).set({ editedAt: now, updatedAt: now, version: sql`${orders.version} + 1` }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
  await tx.update(orderEditSessions).set({ status: "committed", committedEditId: editId, updatedAt: now, version: sql`${orderEditSessions.version} + 1` }).where(and(eq(orderEditSessions.orgId, orgId), eq(orderEditSessions.id, session.id)));
  const [fresh] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
  const after = await refreshFulfillmentState(tx, fresh, now);
  const line = (c: OrderEditChange) => ({ id: c.lineId, variant_id: c.variantId, title: c.title, quantity: c.toQuantity, delta: c.toQuantity - c.fromQuantity });
  await queueEvent(tx, orgId, "orders/edited", {
    order_edit: {
      id: edit.id, admin_graphql_api_id: gid("OrderEdit", edit.id), order_id: Number(order.legacyId), created_at: now.toISOString(), staff_note: input.staffNote, edited_by: input.by,
      notify_customer: input.notifyCustomer,
      line_items: { additions: changes.filter((c) => c.op === "add").map(line), removals: changes.filter((c) => c.op !== "add" && c.toQuantity < c.fromQuantity).map(line) },
      ...(shippingChanges.length ? { shipping_lines: shippingChanges, shipping_difference_minor: calc.shippingDifferenceMinor.toString() } : {}),
      price_difference_minor: calc.differenceMinor.toString(), tax_difference_minor: calc.taxDifferenceMinor.toString(), balance_minor: balanceMinor.toString(), total_minor: calc.totalMinor.toString(),
    },
    order: orderPayload(after),
  });
  await queueEvent(tx, orgId, "orders/updated", orderPayload(after, { current_total_price_minor: calc.totalMinor.toString(), current_total_shipping_minor: calc.shippingMinor.toString(), current_total_tax_minor: calc.taxMinor.toString(), edited_at: now.toISOString() }));
  return { order: after, edit, calc };
}
