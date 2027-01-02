// Governed refunds return each gift-card sale up to its original amount before sending the remainder to the Stripe payment intent.
// Supports both legacy amount-only refunds and Shopify RefundInput (line items with RETURN/CANCEL/NO_RESTOCK restock, shipping,
// explicit transactions, note, notify, currency) plus read-only suggestedRefund previews.
//
// A refund is made in steps, so that a failure at any step leaves a state a re-run of the same request understands:
//   1. One transaction validates under lock, credits the gift cards, records the pending Stripe refunds (cm__refunds, no Stripe id yet),
//      writes cm__refund_lines and cm__refund_plans (with restock_plan). For gift-card-only refunds (stripe_minor = 0), restocking runs in
//      this transaction too. Nothing is sent to Stripe inside a transaction.
//      The Stripe share is made in legs, one per payment intent that holds the money: what an order edit collected by payment link was paid with a payment
//      intent of its own, so a refund can be larger than the order's first payment. Leg 0 is the request id; later legs have an id derived from it.
//   2. Stripe is asked for each leg's share with the leg's id as the idempotency key, and metadata.governance_request_id. A rejection Stripe states
//      outright (a 4xx that is not a conflict) deletes the pending rows of that leg and of every leg after it (and, for leg 0, the cm__refund_lines), under the order's lock, and
//      fails the request without touching stock. Anything else (a timeout, a 5xx) is an unknown outcome: the request stays open and is run again; the re-run first looks for a
//      refund with the leg's id on the payment intent, then asks again with the same key, so Stripe cannot refund twice.
//   3. The Stripe refund is booked into the pending row (the same code a webhook runs, which adopts it by that metadata).
//      Once booked as succeeded, applyPendingRestock runs idempotently under lock (early return if restocked = true).
//   4. The run that ends the request (answered or refused) gives a replacement gift card it made its code, and shows it once. A run stopped
//      before that never showed one, so nothing is lost when the code is made late.
// Re-running a request whose plan exists skips step 1 and returns the stored answer once step 3 is done.
import { createHash, randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import { returnCapacity } from "../returns/packages.ts";
import { claimsReturnedUnits } from "../returns/claims.ts";
import { withTx } from "../db/client.ts";
import type { Db, Tx, Queryable } from "../db/client.ts";
import type { CheckoutDeps } from "../checkout/config.ts";
import type { PaymentGatewayPort, PaymentProviderId, Refund } from "../payments/port.ts";
import { assertStripeRoute, routeColumns } from "../payments/events.ts";
import { refusedByStripe, STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { applyRefundUpdate } from "../checkout/orders.ts";
import { taxColumns, type TaxClient } from "../tax/operations.ts";
import { reverseAfterRefund } from "../checkout/tax-sale.ts";
import { flagRefundTax } from "../checkout/refund-tax-plan.ts";
import { disableRefundedProductCards } from "../giftcards/refunded-products.ts";
import { postGiftEntry } from "../giftcards/tender.ts";
import { issueGiftCard, lockCard, rekeyGiftCard } from "../giftcards/store.ts";
import type { GiftCard } from "../giftcards/store.ts";
import {
  customers, giftCards, govRequests, locations, orderLines, orders, paymentAccounts,
  paymentTransactions, refundLines, refundPlans, refunds, returnLines, returns, storeCreditEntries, variants,
} from "../db/schema.ts";
import { gid, money } from "../format.ts";
import { queueCustomerEvent } from "../customer/events.ts";
import { availableStoreCreditLots } from "../customer/store-credit-tender.ts";
import type { ReturnTaxCredit } from "../db/schema.ts";
import type { RefundRestockEntry } from "../db/schema.ts";
import type { ExecResult } from "../governance/run.ts";
import { logger } from "../ops/log.ts";
import { baseRefundHeldMinor, refundRequestsOn } from "./base-refund-reservation.ts";
import { baseRefundSpend, directRefundRoom } from "./edit-balance.ts";
import type { Actor } from "../governance/port.ts";
import { lockOrder } from "./common.ts";
import { moneySnapshot, processReturn, stampReturnReceipt, type ProcessPlan, type ProcessReceipt } from "../returns/process.ts";
import { lineValue } from "../returns/store.ts";
import { creditsForReturn, takeReturnCredits } from "./return-refund-credit.ts";
import { fenceRefusal } from "./fence.ts";
import { isPartialRefund } from "../money/tax-split.ts";
import { flagUnverifiedTaxSplit } from "./tax-split-flag.ts";
import { orderRefMatch } from "./holds.ts";
import {
  calculateRefundMath, checkRequestedTenders, computeSuggestedTransactions, splitRefundRows, effectiveNoteOf, LANDED_FIELDS,
  isShopifyRefundInput, parseDecimalMinor, parseRefundBody, parseSuggestBody, parseSuggestQuery, RefundError, refundError, share,
} from "./refund-calc.ts";
import type {
  ParsedRefundBody, RefundInput, RefundLineItemInput, RefundShippingInput, RefundTransactionInput,
  SuggestRefundInput, SuggestedTransaction, TenderGiftSale,
} from "./refund-calc.ts";
import { statedBeyondPaid } from "./imported-refunds.ts";
import { activeDefaultLocationId, applyPendingRestockInTx, executeRestockInTx } from "./refund-restock.ts";
import { activeReturnLines, failedSplitRefundLines, liveDirectRefundLines, returnRefundClaims } from "./return-refund-balance.ts";
import { settleFirst } from "./paid-units.ts";
import { sumMinor } from "../money/paid-units.ts";
import { paidLineOf, paidUnits } from "./paid-units-loader.ts";
import { lineStates, orderedQuantity, refreshFulfillmentState } from "./state.ts";
import { stockLocation } from "./stock.ts";
import { allocateOrderRefund, editPayments, refundLegs, routeMatches, totalRoom } from "./payment-intents.ts";
import { queueRefundCreated, queueRequestRefundCreated } from "./refund-webhook.ts";
import { prepareLandedCostDrawback } from "../landed-cost/operations.ts";
import { landedAmounts, priceLandedRefund } from "./refund-landed-cost.ts";
import { minMinor, positiveMinor, shareMinorRounded, subtractMinor } from "../money/money.ts";

export {
  RefundError, parseRefundBody, parseSuggestBody, parseSuggestQuery, isShopifyRefundInput,
};
export type {
  ParsedRefundBody, RefundInput, RefundLineItemInput, RefundShippingInput, RefundTransactionInput,
  SuggestRefundInput, SuggestedTransaction,
};

/** Classify an executor fault against the committed plan, even when a retry failed before loading that plan. */
export async function refundExecutionError(db: Db, orgId: string, requestId: string, error: unknown): Promise<unknown> {
  if (error instanceof RefundError) return error;
  const mayHaveReplacement = await withTx(db, async tx => {
    const [plan] = await tx.select({ cardId: refundPlans.replacementGiftCardId }).from(refundPlans)
      .where(and(eq(refundPlans.orgId, orgId), eq(refundPlans.requestId, requestId)));
    return Boolean(plan?.cardId);
  }).catch(() => true); // If the plan is unreadable, it is unsafe to declare that the refund failed.
  return mayHaveReplacement
    ? new RefundError(502, "The refund could not finish. Finish the request or retry with the same Idempotency-Key.", true)
    : error;
}

/** Shared HTTP JSON body for a RefundError, including any one-time replacement gift card code. */
export function refundErrorBody(error: RefundError): Record<string, unknown> {
  return {
    error: error.message,
    ...(error.status < 500
      ? { userErrors: error.userErrors?.length ? error.userErrors : [{ field: null, message: error.message, code: error.status === 404 ? "NOT_FOUND" : error.status === 403 ? "ACCESS_DENIED" : "INVALID" }] }
      : {}),
    ...error.once,
  };
}

/** Which order lines a refund is for (Shopify's RefundInput.refundLineItems, the line's id and units), as the line check of a Base request reads them. */
export type RefundLineItem = { lineItemId: string; quantity: number };

/** Builds the canonical governance params object for cm.payment.refund. */
export function buildRefundParams(
  idOrNumber: string,
  parsed: ParsedRefundBody,
  amountMinor: number | undefined,
  currency: string | undefined,
): Record<string, unknown> {
  return {
    idOrNumber,
    ...(amountMinor !== undefined ? { amountMinor } : {}),
    ...Object.fromEntries(LANDED_FIELDS.filter(field => parsed[field] !== undefined).map(field => [field, parsed[field]])),
    ...(parsed.orderId !== undefined ? { orderId: parsed.orderId } : {}),
    ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
    ...(parsed.note !== undefined ? { note: parsed.note } : {}),
    ...(parsed.notify !== undefined ? { notify: parsed.notify } : {}),
    ...(parsed.refundLineItems !== undefined ? { refundLineItems: parsed.refundLineItems } : {}),
    ...(parsed.shipping !== undefined ? { shipping: parsed.shipping } : {}),
    ...(parsed.transactions !== undefined ? { transactions: parsed.transactions } : {}),
    ...(currency !== undefined ? { currency } : {}),
  };
}

/** Reconstructs and re-validates RefundInput from stored governance params. */
/**
 * A refund's input with #39's `shippingMinor`: the part of `amountMinor` that returns shipping (Admin GraphQL refundCreate stores it beside
 * `amountMinor` and `lineItems`), checked against the shipping left, and the lines against the rest of the amount.
 */
export type RefundRequestInput = RefundInput & { shippingMinor?: number; processing?: { plan: ProcessPlan; app?: Actor["app"] } };

export function parseStoredRefundParams(p: Record<string, unknown>): RefundRequestInput {
  const idOrNumber = typeof p.idOrNumber === "string" ? p.idOrNumber : "";
  const raw: Record<string, unknown> = {};
  const shopify = p.refundLineItems !== undefined || p.shipping !== undefined || p.transactions !== undefined;
  if (!shopify && p.amountMinor !== undefined) raw.amountMinor = p.amountMinor;
  for (const field of LANDED_FIELDS) if (p[field] !== undefined) raw[field] = p[field];
  if (p.orderId !== undefined) raw.orderId = p.orderId;
  if (p.reason !== undefined) raw.reason = p.reason;
  if (p.note !== undefined) raw.note = p.note;
  if (p.notify !== undefined) raw.notify = p.notify;
  if (p.currency !== undefined) raw.currency = p.currency;
  if (p.refundLineItems !== undefined) raw.refundLineItems = p.refundLineItems;
  else if (p.lineItems !== undefined) raw.refundLineItems = p.lineItems;
  if (p.shipping !== undefined) raw.shipping = p.shipping;
  if (p.transactions !== undefined) raw.transactions = p.transactions;
  if (typeof p.amountMinor !== "number" || !Number.isSafeInteger(p.amountMinor) || p.amountMinor < 1) {
    throw refundError(409, "This refund needs an approved amount before it can execute", "amountMinor");
  }
  return {
    idOrNumber, ...parseRefundBody(raw), approvedAmountMinor: p.amountMinor, ...(typeof p.returnId === "string" ? { returnId: p.returnId } : {}),
    ...(p.shippingMinor !== undefined ? { shippingMinor: p.shippingMinor as number } : {}),
  };
}

type OrderRow = typeof orders.$inferSelect;

/** Shared loader, validator, and calculator used by both suggestedRefund (read-only) and refundCreate (write). */
async function evaluateRefund(
  db: Queryable,
  orgId: string,
  ref: string,
  spec: Omit<RefundRequestInput, "idOrNumber">,
  opts: { lock: boolean; requireRefundable: boolean; requestId?: string },
) {
  const match = orderRefMatch(ref);
  if (!match) throw refundError(404, "order not found");
  const readOrder = db.select().from(orders).where(and(eq(orders.orgId, orgId), match)).limit(1);
  const [order] = await (opts.lock ? readOrder.for("update") : readOrder);
  if (!order) throw refundError(404, "order not found");
  if (opts.requireRefundable && order.source === "shopify") throw refundError(409, "Imported Shopify orders are read-only");
  // The fence (orders/fence.ts): a refund by unit, or one that pays a return, is not available on an edited or exchanged order, or one with two Stripe payments.
  // A refund by amount is. Asked here so that the request, the preview and the execution under the order lock all read the one rule.
  if (spec.refundLineItems?.length || spec.returnId !== undefined) {
    const refusal = await fenceRefusal(db, order, "refund_items");
    if (refusal) throw refundError(409, refusal);
  }
  function checkOrderId(id: string | undefined, field: string) {
    if (id !== undefined && id !== order.id && id !== `gid://shopify/Order/${order.legacyId}`) {
      throw refundError(400, "orderId must identify the order in the URL", field);
    }
  }
  checkOrderId(spec.orderId, "orderId");
  spec.transactions?.forEach((transaction, index) => checkOrderId(transaction.orderId, `transactions[${index}].orderId`));
  if (spec.currency !== undefined && spec.currency !== order.currency) {
    throw refundError(409, `currency ${spec.currency} does not match order currency ${order.currency}`, "currency");
  }

  const sales = await db.select().from(paymentTransactions).where(and(
    eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id),
    eq(paymentTransactions.provider, "gift_card"), eq(paymentTransactions.kind, "sale"),
  )).orderBy(asc(paymentTransactions.giftCardId), asc(paymentTransactions.createdAt), asc(paymentTransactions.id));
  const storeCreditSales = await db.select().from(paymentTransactions).where(and(
    eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id),
    eq(paymentTransactions.provider, "store_credit"), eq(paymentTransactions.kind, "sale"),
    eq(paymentTransactions.status, "succeeded"),
  )).orderBy(asc(paymentTransactions.createdAt), asc(paymentTransactions.id));
  const capacity = spec.refundLineItems?.some(item => item.restockType === "RETURN" || item.restockType === "CANCEL")
    ? await returnCapacity(db, orgId, order.id) : null;
  const states = capacity?.states ?? await lineStates(db, orgId, order.id);
  const paid = await paidUnits(db, order);
  const [refundAgg] = await db.select({
    pendingAmount: sql<string>`coalesce(sum(${refunds.amountMinor}) filter (where ${refunds.status} = 'pending'), 0)`,
    refundedShipping: sql<string>`coalesce(sum(${refunds.shippingMinor}), 0)`,
    duty: sql<string>`coalesce(sum(${refunds.dutyMinor}), 0)`,
    importTax: sql<string>`coalesce(sum(${refunds.importTaxMinor}), 0)`,
    customsFee: sql<string>`coalesce(sum(${refunds.customsFeeMinor}), 0)`,
    refundedTax: sql<string>`coalesce(sum(${refunds.taxMinor}), 0)`,
  }).from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order.id), inArray(refunds.status, ["succeeded", "pending"])));
  // An imported order's refunds are its source's history, each with the shipping tax it gave back stored: its tax beyond its lines' tax
  // (src/importer/writes.ts refundSplit). The calculator shares the order's shipping tax over its shipping by amount, which is right only when
  // every unit of freight carries the same tax: after a 5.00 untaxed freight line was refunded it counted 0.50 of a 1.00 shipping tax as given
  // back, offered 5.50 for the 6.00 left and put the other 0.50 on a tax-free item (Codex IMPREV2 #3). So for such an order the calculator sees
  // the shipping and shipping tax not yet refunded, from the stored rows, as the whole. A native order is computed as before.
  // An imported refund that kept a fee returned its freight and tax as stated, though it paid less (src/orders/imported-refunds.ts): what is left to
  // give back counts them returned (Codex IMPREV5 #1). A native order has none.
  const beyond = order.source !== null ? [...statedBeyondPaid(order.shopifyHistory).values()] : [];
  const beyondLine = new Map<string, bigint>();
  for (const b of beyond) for (const [line, t] of Object.entries(b.lines)) beyondLine.set(line, sumMinor(beyondLine.get(line) ?? 0n, t));
  const refundedShipping = sumMinor(BigInt(refundAgg.refundedShipping), ...beyond.map((b) => b.shipping));
  const refundedTax = sumMinor(BigInt(refundAgg.refundedTax), ...beyond.map((b) => b.tax));
  const shippingStillOwed = order.source !== null && order.shippingTaxMinor !== null && refundedShipping > 0n
    ? await shippingNotRefunded(db, orgId, order, refundedShipping, refundedTax, sumMinor(0n, ...beyondLine.values())) : null;
  if (opts.requireRefundable) {
    if (!(order.providerPaymentId ?? order.stripePaymentIntentId) && !sales.length && !storeCreditSales.length && !(await editPayments(db, order)).length) throw new RefundError(409, `order #${order.number} has no Stripe payment to refund`);
    if (order.financialStatus !== "paid" && order.financialStatus !== "partially_refunded") {
      throw new RefundError(409, `order #${order.number} is ${order.financialStatus}, not paid: there is nothing to refund`);
    }
  }

  const requestedLines = spec.refundLineItems ?? [];
  const stateById = new Map(states.map((s) => [s.line.id, s]));
  const priorByLine = new Map<string, { qty: number; paid: bigint }>();
  // An imported order its source called tax-included that is stored as listed (a tip, or freight tax its file lacks: src/importer/writes.ts
  // orderMoney): its prices hold their own tax, and its stored tax is what its lines and freight leave of its total, a tip's share too, so no line
  // or freight is given any of it (Codex IMPREV5 #2: an exempt 100.00 book quoted 102.27 beside a 5.00 tip). Native orders are as before.
  const listedWithTax = order.source !== null && !order.taxesIncluded && (order.shopifyHistory as { taxesIncluded?: unknown } | null)?.taxesIncluded === true;
  // An imported order's refunds gave each stored row Shopify's money, which need not be the row's share by units: what is left of each row is shared
  // over its units left (refund-calc.ts calculateRefundMath), so its last units quote exactly what remains (Codex IMPREV3 #1b). Native orders do not read it.
  const importedPrior = new Map<string, { amount: bigint; tax: bigint }>();
  let alreadyRefundedLineSubtotalsMinor = 0n;
  for (const row of await liveDirectRefundLines(db, orgId, order.id)) {
    const prior = priorByLine.get(row.lineId) ?? { qty: 0, paid: 0n };
    priorByLine.set(row.lineId, { qty: prior.qty + row.quantity, paid: prior.paid + row.amount + row.tax });
    // The units' stated value, not what the refund paid: a refund that paid less (a fee kept) gave those units back all the same.
    // Its tax is what the refunds actually gave back on the line, so the units left share the tax left (Codex IMPREV4 #3).
    const given = importedPrior.get(row.lineId) ?? { amount: 0n, tax: 0n };
    importedPrior.set(row.lineId, { amount: sumMinor(given.amount, row.subtotal > 0n ? row.subtotal : row.amount), tax: sumMinor(given.tax, row.tax) });
    alreadyRefundedLineSubtotalsMinor += row.subtotal > 0n ? row.subtotal : row.amount;
  }
  // The tax a fee kept refund stated on each line beyond what it paid is that line's, given back (Codex IMPREV5 #1).
  for (const [line, t] of beyondLine) {
    const given = importedPrior.get(line) ?? { amount: 0n, tax: 0n };
    importedPrior.set(line, { ...given, tax: sumMinor(given.tax, t) });
  }
  // A listed order's prices hold their tax, and its refund lines keep their tax apart (src/importer/writes.ts refundSplit; Codex IMPREV6 #5): what they
  // gave back of a line's value is their subtotal and their tax.
  if (listedWithTax) {
    for (const [line, given] of importedPrior) {
      importedPrior.set(line, { ...given, amount: sumMinor(given.amount, given.tax) });
      alreadyRefundedLineSubtotalsMinor = sumMinor(alreadyRefundedLineSubtotalsMinor, given.tax);
    }
  }
  // A refund whose first row failed after part of it was paid (a gift card, a later leg) keeps its units and the money that left.
  for (const row of await failedSplitRefundLines(db, orgId, order.id)) {
    const prior = priorByLine.get(row.lineId) ?? { qty: 0, paid: 0n };
    priorByLine.set(row.lineId, { qty: prior.qty + row.quantity, paid: sumMinor(prior.paid, row.amount) });
    alreadyRefundedLineSubtotalsMinor = sumMinor(alreadyRefundedLineSubtotalsMinor, row.amount);
  }
  const exchangedByLine = new Map<string, number>();
  if (requestedLines.length) {
    for (const { line } of await activeReturnLines(db, orgId, order.id, true)) {
      exchangedByLine.set(line.orderLineId, (exchangedByLine.get(line.orderLineId) ?? 0) + line.quantity);
    }
  }

  // Preload referenced variants and active locations needed to validate restock lines.
  const variantIds = [...new Set(requestedLines.flatMap((item) => {
    const s = stateById.get(item.lineItemId);
    if (!s || s.line.components.length > 0 || !s.line.variantId) return [];
    return [s.line.variantId];
  }))];
  const explicitLocationIds = [...new Set(requestedLines
    .filter((item) => item.locationId !== null && !item.locationId.startsWith("gid://"))
    .map((item) => item.locationId!))];
  const needsDefaultLocation = requestedLines.some((item) => item.restockType === "RETURN" && item.locationId === null);

  const variantRows = variantIds.length
    ? await db.select({ id: variants.id, inventoryTracked: variants.inventoryTracked }).from(variants)
      .where(and(eq(variants.orgId, orgId), inArray(variants.id, variantIds)))
    : [];
  const activeLocationRows = explicitLocationIds.length
    ? await db.select({ id: locations.id }).from(locations)
      .where(and(eq(locations.orgId, orgId), eq(locations.active, true), inArray(locations.id, explicitLocationIds)))
    : [];
  const defaultLoc = needsDefaultLocation ? await activeDefaultLocationId(db, orgId) : null;

  const variantById = new Map(variantRows.map((v) => [v.id, v]));
  const activeLocationIds = new Set(activeLocationRows.map((l) => l.id));

  const claims = (await returnRefundClaims(db, orgId, order.id)).filter((r) => r.requestId !== opts.requestId);
  // Return refund requests Commerce runs reserve their unbooked amount; a refund Base runs is held by Base's own reservation (BASE0).
  const reserved = claims.reduce((sum, claim) => sum + claim.reservedMinor, 0n) + await baseRefundHeldMinor(db, order, opts.requestId);
  // A line's own tax: what it was placed with, or what the recovery sweep read from the paid breakdown (db/0727) or an edit set, as paidLineOf
  // reads it. While any line's tax is still unknown (pending, review) none is used: the order's tax is shared out by value, as before.
  const lineTaxKnown = states.every((s) => s.line.taxRecoveryState !== "pending" && s.line.taxRecoveryState !== "review");
  const lineTaxOf = (line: (typeof states)[number]["line"]) =>
    lineTaxKnown && line.editedQuantity !== 0 ? line.editedTaxMinor ?? line.taxMinor : line.taxMinor;
  const lineCalcInputs = [];
  for (let i = 0; i < requestedLines.length; i++) {
    const item = requestedLines[i];
    const prefix = `refundLineItems[${i}]`;
    const state = stateById.get(item.lineItemId);
    if (!state) {
      throw refundError(404, `line item ${item.lineItemId} is not on order #${order.number}`, `${prefix}.lineItemId`, "NOT_FOUND");
    }
    if (item.locationId !== null && !activeLocationIds.has(item.locationId)) {
      throw refundError(404, `location ${item.locationId} not found`, `${prefix}.locationId`, "NOT_FOUND");
    }
    const prior = priorByLine.get(item.lineItemId);
    // What the customer paid for the line (orders/paid-units.ts): its edited quantity less the units refunded on it that no cut took off, none while a raise on it is
    // owed; a line an edit or an exchange added is refunded by neither (a line an exchange added from the exchange's money, in returns/).
    const line = paidLineOf(state.line, paid, { unitsRefunded: prior?.qty ?? 0, unitsClaimed: exchangedByLine.get(item.lineItemId) ?? 0, cashRefundedMinor: prior?.paid ?? 0n });
    if (line.owed && !state.line.addedByReturnId) throw refundError(409, settleFirst(state.line.productTitle, "refunding"), `${prefix}.lineItemId`);
    const alreadyRefundedQty = line.refundedOnLine;
    const remainingRefundableQty = state.line.addedByEditId || state.line.addedByReturnId ? 0 : line.refundableUnits;
    if (item.quantity > remainingRefundableQty) {
      throw refundError(409, `only ${remainingRefundableQty} unit(s) of "${state.line.productTitle}" can still be refunded, not ${item.quantity}`, `${prefix}.quantity`);
    }

    const stockVariants = state.line.components.length > 0
      ? state.line.components.filter((c) => c.tracked).map((c) => c.variantId)
      : state.line.variantId ? [state.line.variantId] : [];
    const restockable = state.line.components.length > 0
      ? stockVariants.length > 0
      : Boolean(state.line.variantId && variantById.get(state.line.variantId)?.inventoryTracked);

    let resolvedLocationId: string | null = null;
    if (item.restockType === "CANCEL") {
      if (order.status === "cancelled") {
        throw refundError(409, `order #${order.number} is cancelled: cannot CANCEL-restock`, `${prefix}.restockType`);
      }
      const unshipped = capacity?.unshipped.get(item.lineItemId) ?? 0;
      if (item.quantity > unshipped) {
        throw refundError(409, `only ${unshipped} unfulfilled unit(s) of "${state.line.productTitle}" can be CANCEL-restocked, not ${item.quantity}`, `${prefix}.quantity`);
      }
      let firstCommittedLoc: string | null = null;
      for (const vid of stockVariants) {
        const committedLoc = await stockLocation(db, orgId, order.id, vid);
        if (committedLoc) {
          if (firstCommittedLoc === null) firstCommittedLoc = committedLoc;
          if (item.locationId !== null && committedLoc !== item.locationId) {
            throw refundError(409, `location ${item.locationId} does not match the committed stock location for "${state.line.productTitle}"`, `${prefix}.locationId`);
          }
        }
      }
      resolvedLocationId = item.locationId ?? firstCommittedLoc;
    } else if (item.restockType === "RETURN") {
      const returnableQty = Math.max(0, capacity?.free.get(item.lineItemId) ?? 0);
      if (item.quantity > returnableQty) {
        throw refundError(409, `only ${returnableQty} fulfilled unit(s) of "${state.line.productTitle}" can be RETURN-restocked, not ${item.quantity}`, `${prefix}.quantity`);
      }
      if (item.locationId !== null) {
        resolvedLocationId = item.locationId;
      } else {
        if (restockable && !defaultLoc) {
          throw refundError(409, "The shop has no active location to restock into", `${prefix}.locationId`);
        }
        resolvedLocationId = defaultLoc;
      }
    }

    lineCalcInputs.push({
      quoteLineId: state.line.requiresShipping ? state.line.taxReference ?? state.line.id : null, fulfilled: state.fulfilled,
      lineItemId: item.lineItemId,
      quantity: item.quantity,
      restockType: item.restockType,
      locationId: resolvedLocationId,
      restockable,
      // The line as it stands: the units it holds now, at their share of the placed discount and with the edit's own (lineValue, the value a return of it takes).
      placedQuantity: Math.max(1, state.ordered),
      unitPriceMinor: state.line.unitPriceMinor,
      discountMinor: (state.line.discountMinor * BigInt(Math.max(1, state.ordered))) / BigInt(state.line.quantity) + state.line.editDiscountMinor,
      taxMinor: lineTaxOf(state.line),
      alreadyRefundedQty,
      ...(order.source !== null ? { alreadyRefunded: importedPrior.get(item.lineItemId) ?? { amount: 0n, tax: 0n } } : {}),
    });
  }

  const sumOrderLinesTaxMinor = states.map((s) => ({ line: { taxMinor: lineTaxOf(s.line) } })).reduce((sum, s) => sum + s.line.taxMinor, 0n);
  // Whether this refund leaves no unit of any line to refund (a line an edit or an exchange added is never refunded by line).
  const requestedUnits = new Map<string, number>();
  for (const item of requestedLines) requestedUnits.set(item.lineItemId, (requestedUnits.get(item.lineItemId) ?? 0) + item.quantity);
  const completesMerchandise = requestedLines.length > 0 && states.every((s) => s.line.addedByEditId || s.line.addedByReturnId
    || paidLineOf(s.line, paid, { unitsRefunded: priorByLine.get(s.line.id)?.qty ?? 0, unitsClaimed: exchangedByLine.get(s.line.id) ?? 0, cashRefundedMinor: priorByLine.get(s.line.id)?.paid ?? 0n })
      .refundableUnits <= (requestedUnits.get(s.line.id) ?? 0));

  // A renewal whose invoice could not tell its shipping line from a line of the same name and price keeps its shipping tax unknown and its lines in
  // tax review (subscriptions/webhooks.ts). Until the review, the order's tax cannot be split between the lines and the shipping: a refund of either
  // waits for it, as a return does. Only a subscription's order: a native order in this legacy shape refunds as before.
  const shippingAsked = spec.shipping ?? (spec.shippingMinor !== undefined ? { amountMinor: spec.shippingMinor } : undefined);
  const refundsShipping = shippingAsked !== undefined && (shippingAsked.fullRefund === true || (shippingAsked.amountMinor ?? 0) > 0 || /[1-9]/.test(shippingAsked.amount ?? ""));
  if ((refundsShipping || requestedLines.length > 0) && order.subscriptionContractId !== null && order.shippingMinor > 0n && order.shippingTaxMinor === null
    && order.taxMinor > 0n && states.some((s) => s.line.taxRecoveryState === "review")) {
    throw refundError(409, `the shipping tax of order #${order.number} is not known until the tax review of its lines is done: refund after the review`, refundsShipping ? "shipping" : "refundLineItems");
  }
  const shippingTaxMinor = orderShippingTax(order, lineTaxKnown, sumOrderLinesTaxMinor);
  const baseMath = calculateRefundMath({
    currency: order.currency,
    subtotalMinor: order.subtotalMinor,
    discountMinor: order.discountMinor,
    shippingMinor: shippingStillOwed?.shippingMinor ?? order.shippingMinor,
    taxMinor: listedWithTax ? 0n : shippingStillOwed?.orderTaxMinor ?? order.taxMinor,
    shippingTaxMinor: shippingStillOwed?.taxMinor ?? shippingTaxMinor,
    capturedMinor: order.capturedMinor,
    refundedMinor: order.refundedMinor,
    pendingRefundsMinor: BigInt(refundAgg.pendingAmount) + reserved,
    alreadyRefundedShippingMinor: shippingStillOwed ? 0n : refundedShipping,
    alreadyRefundedTaxMinor: shippingStillOwed?.refundedTaxMinor ?? refundedTax,
    alreadyRefundedLineSubtotalsMinor,
    sumOrderLinesTaxMinor,
    lines: lineCalcInputs,
    // Admin GraphQL names its shipping as shippingMinor: the refund row stores it and its tax as REST's `shipping` does.
    shipping: spec.shipping ?? (spec.shippingMinor !== undefined ? { amountMinor: spec.shippingMinor } : undefined),
    transactions: spec.transactions,
    completesMerchandise,
  });
  const math = await priceLandedRefund(db, order, spec, baseMath, lineCalcInputs, completesMerchandise, {
    dutyMinor: BigInt(refundAgg.duty), importTaxMinor: BigInt(refundAgg.importTax), customsFeeMinor: BigInt(refundAgg.customsFee),
  });

  if (math.lines.length) {
    for (const [index, line] of math.lines.entries()) {
      const claimed = claims.reduce((sum, r) => sum + (r.lines.get(line.lineItemId) ?? 0n), 0n);
      if (!claimed) continue;
      const { line: item } = stateById.get(line.lineItemId)!;
      // The units an exchange took are not refundable in cash, so they are not part of the value a refund or a return refund can claim;
      // nor are the units an edit took off, which the edit refunded: the line is worth what its units now are.
      const left = paidLineOf(item, paid, { unitsRefunded: 0, unitsClaimed: exchangedByLine.get(item.id) ?? 0, cashRefundedMinor: priorByLine.get(item.id)?.paid ?? 0n }).refundableValueMinor - claimed;
      if (line.subtotalMinor + line.taxMinor > left) {
        throw refundError(409, `"${item.productTitle}" already has a refund for some or all of these units`, `refundLineItems[${index}].quantity`);
      }
    }
  }
  // The tax a listed order's prices hold, as its source stated it (Codex IMPREV6 #5): each line's tax left (its stored tax less what its refunds
  // stated back) shared over its units left, and the freight's (its stated tax lines less its refunds' stated shipping tax) shared over the freight
  // left. The preview shows it inside the amounts it quotes, which it leaves as they are.
  const listedTax = listedWithTax ? (() => {
    const history = order.shopifyHistory as { shippingLines?: { taxLines?: { amountMinor?: number }[] }[]; refunds?: { shippingTaxMinor?: number }[] } | null;
    const freightTax = sumMinor(...(history?.shippingLines ?? []).flatMap((x) => (x.taxLines ?? []).map((t) => BigInt(t.amountMinor ?? 0))));
    const freightTaxLeft = positiveMinor(subtractMinor(freightTax, sumMinor(...(history?.refunds ?? []).map((r) => BigInt(r.shippingTaxMinor ?? 0)))));
    const lines = math.lines.map((l) => {
      const state = stateById.get(l.lineItemId)!;
      const unitsLeft = BigInt(Math.max(0, state.ordered - (priorByLine.get(l.lineItemId)?.qty ?? 0)));
      const taxLeft = positiveMinor(subtractMinor(lineTaxOf(state.line), importedPrior.get(l.lineItemId)?.tax ?? 0n));
      return unitsLeft === 0n ? 0n : minMinor(shareMinorRounded(taxLeft, BigInt(l.quantity), unitsLeft), l.subtotalMinor);
    });
    const shipping = math.maxShippingMinor > 0n ? minMinor(shareMinorRounded(freightTaxLeft, math.shippingMinor, math.maxShippingMinor), math.shippingMinor) : 0n;
    return { lines, shipping };
  })() : null;
  return { order, sales, math, listedTax, shippingTaxMinor };
}

/**
 * The order's shipping tax, as the refund calculation receives it: the order's own, or, for a subscription's order whose lines' tax is all known (a
 * person cleared the review, to zero too), the rest of its tax. The calculation alone takes a zero sum of line tax as "not itemized" and would give
 * the shipping none. Null: not known. checkRefund reads the same figure for the shipping a refund names.
 */
function orderShippingTax(order: OrderRow, lineTaxKnown: boolean, sumOrderLinesTaxMinor: bigint): bigint | null {
  return order.shippingTaxMinor ?? (order.subscriptionContractId !== null && lineTaxKnown && order.shippingMinor > 0n
    ? positiveMinor(subtractMinor(order.taxMinor, sumOrderLinesTaxMinor)) : null);
}

async function storeCreditRefundable(db: Queryable, orgId: string, order: OrderRow) {
  const sales = await db.select({ id: paymentTransactions.id, amountMinor: paymentTransactions.amountMinor }).from(paymentTransactions)
    .where(and(
      eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id),
      eq(paymentTransactions.provider, "store_credit"), eq(paymentTransactions.kind, "sale"), eq(paymentTransactions.status, "succeeded"),
    )).orderBy(asc(paymentTransactions.createdAt), asc(paymentTransactions.id));
  if (!sales.length) return null;
  const refunded = await db.select({ amountMinor: paymentTransactions.amountMinor }).from(paymentTransactions)
    .where(and(
      eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id),
      eq(paymentTransactions.provider, "store_credit"), eq(paymentTransactions.kind, "refund"), eq(paymentTransactions.status, "succeeded"),
    ));
  const sold = sumMinor(...sales.map((s) => s.amountMinor));
  const back = sumMinor(...refunded.map((r) => r.amountMinor));
  const availableMinor = sold > back ? subtractMinor(sold, back) : 0n;
  if (availableMinor <= 0n) return null;
  const [customer] = order.customerId
    ? await db.select({ id: customers.id, redactedAt: customers.redactedAt }).from(customers)
      .where(and(eq(customers.orgId, orgId), eq(customers.id, order.customerId))).limit(1)
    : [];
  return { transactionId: sales[0].id, availableMinor, usable: Boolean(customer && !customer.redactedAt) };
}

/** How `amount` goes back, tender by tender, in the order the refund pays back: usable gift cards, store credit, Stripe, then a replacement gift card. */
async function tenderPlan(db: Queryable, orgId: string, order: OrderRow, sales: (typeof paymentTransactions.$inferSelect)[], amount: bigint): Promise<SuggestedTransaction[]> {
  if (amount <= 0n) return [];
  const giftCardIds = [...new Set(sales.map((s) => s.giftCardId).filter((id): id is string => id !== null))];
  const cardRows = giftCardIds.length
    ? await db.select({ id: giftCards.id, status: giftCards.status, expiresAt: giftCards.expiresAt }).from(giftCards)
      .where(and(eq(giftCards.orgId, orgId), inArray(giftCards.id, giftCardIds)))
    : [];
  const giftCredits = giftCardIds.length
    ? await db.select({ giftCardId: paymentTransactions.giftCardId, amountMinor: paymentTransactions.amountMinor }).from(paymentTransactions)
      .where(and(eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id), eq(paymentTransactions.provider, "gift_card"), eq(paymentTransactions.kind, "refund")))
    : [];
  const now = new Date();
  const cardById = new Map(cardRows.map((c) => [c.id, c]));
  const tenderGiftSales: TenderGiftSale[] = [];
  for (const sale of sales) {
    if (!sale.giftCardId) continue;
    const paidBack = giftCredits.filter((r) => r.giftCardId === sale.giftCardId).reduce((sum, r) => sum + r.amountMinor, 0n);
    const available = sale.amountMinor - paidBack;
    if (available <= 0n) continue;
    const card = cardById.get(sale.giftCardId);
    const usable = Boolean(card && card.status === "active" && (!card.expiresAt || card.expiresAt > now));
    tenderGiftSales.push({ transactionId: sale.id, giftCardId: sale.giftCardId, availableMinor: available, usable });
  }
  const storeCredit = await storeCreditRefundable(db, orgId, order);
  return computeSuggestedTransactions(amount, tenderGiftSales, async (remaining) => {
    const { legs } = await allocateOrderRefund(db, order, remaining);
    if (!legs.length) return [];
    const provider: PaymentProviderId = order.paymentProvider ?? "stripe";
    const payments = await db.select({
      id: paymentTransactions.id, intent: paymentTransactions.providerPaymentId,
    }).from(paymentTransactions).where(and(
      eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id),
      eq(paymentTransactions.provider, provider), inArray(paymentTransactions.kind, ["sale", "capture"]),
      eq(paymentTransactions.status, "succeeded"),
      inArray(paymentTransactions.providerPaymentId, legs.map((leg) => leg.paymentIntent)),
    ));
    const parents = new Map(payments.map((payment) => [payment.intent, payment.id]));
    return legs.map((leg) => ({
      gateway: provider, transactionId: parents.get(leg.paymentIntent) ?? null,
      amountMinor: leg.amountMinor, roomMinor: leg.roomMinor,
    }));
  }, storeCredit);
}

/**
 * An imported order's shipping and shipping tax that no live refund gave back yet: the stored shipping less the refunds' shipping, and the stored
 * shipping tax less what the refunds' tax holds beyond their lines' tax (each at least 0).
 */
async function shippingNotRefunded(db: Queryable, orgId: string, order: OrderRow, refundedShipping: bigint, refundedTax: bigint, lineTaxBeyondPaid: bigint) {
  const [row] = await db.select({ lineTax: sql<string>`coalesce(sum(${refundLines.taxMinor}), 0)` }).from(refundLines)
    .innerJoin(refunds, and(eq(refunds.orgId, refundLines.orgId), eq(refunds.id, refundLines.refundId)))
    .where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order.id), inArray(refunds.status, ["succeeded", "pending"])));
  const shippingTax = order.shippingTaxMinor ?? 0n;
  const taxBack = positiveMinor(subtractMinor(refundedTax, sumMinor(BigInt(row.lineTax), lineTaxBeyondPaid)));
  const shippingTaxBack = taxBack < shippingTax ? taxBack : shippingTax;
  // The shipping tax given back leaves the order's tax and its refunded tax alike, so what the calculator calls merchandise tax (the order's tax
  // less the shipping's) stays the merchandise's (Codex IMPREV3 #2: a tax-free item previewed 100.50 after a taxed freight refund).
  return {
    shippingMinor: positiveMinor(subtractMinor(order.shippingMinor, refundedShipping)),
    taxMinor: subtractMinor(shippingTax, shippingTaxBack),
    orderTaxMinor: positiveMinor(subtractMinor(order.taxMinor, shippingTaxBack)),
    refundedTaxMinor: subtractMinor(refundedTax, shippingTaxBack),
  };
}

/** Read-only preview of a refund (Shopify order.suggestedRefund): subtotals, tax, shipping, restockability, and suggested tender transactions. */
export async function suggestRefund(db: Queryable, orgId: string, ref: string, input: SuggestRefundInput) {
  const { order, sales, math, listedTax } = await evaluateRefund(
    db, orgId, ref, { refundLineItems: input.refundLineItems, shipping: input.shipping }, { lock: false, requireRefundable: false },
  );
  // A listed order's quote holds its tax inside what it quotes (evaluateRefund listedTax): the tax is shown, the subtotals are what is left of them.
  const inner = listedTax ? sumMinor(...listedTax.lines, listedTax.shipping) : 0n;

  const suggestedAmountMinor = math.payableMinor;
  const suggestedTransactions = await tenderPlan(db, orgId, order, sales, suggestedAmountMinor);

  return {
    suggestedRefund: {
      currency: order.currency,
      amountMinor: String(suggestedAmountMinor),
      ...(order.landedCostMode === "ddp" ? landedAmounts(math) : {}),
      ...(suggestedAmountMinor < math.calculatedTotalMinor ? { balanceAdjustmentMinor: String(suggestedAmountMinor - math.calculatedTotalMinor) } : {}),
      subtotalMinor: String(subtractMinor(math.subtotalMinor, listedTax ? sumMinor(...listedTax.lines) : 0n)),
      totalTaxMinor: String(sumMinor(math.totalTaxMinor, inner)),
      maximumRefundableMinor: String(math.maximumRefundableMinor),
      shipping: {
        amountMinor: String(math.shippingMinor),
        taxMinor: String(sumMinor(math.shippingTaxMinor, listedTax?.shipping ?? 0n)),
        maximumRefundableMinor: String(math.maxShippingMinor),
      },
      refundLineItems: math.lines.map((l, i) => ({
        lineItemId: l.lineItemId,
        quantity: l.quantity,
        restockType: l.restockType,
        locationId: l.locationId,
        subtotalMinor: String(subtractMinor(l.subtotalMinor, listedTax?.lines[i] ?? 0n)),
        totalTaxMinor: String(sumMinor(l.taxMinor, listedTax?.lines[i] ?? 0n)),
        restockable: l.restockable,
      })),
      suggestedTransactions,
    },
  };
}

/** Validates the order, lines, restock caps, shipping, transactions, and refundable balance. Throws RefundError on refusal. */
export async function checkRefund(db: Queryable, orgId: string, input: RefundRequestInput, lock = false, requestId?: string, opts?: { skipTenderCheck?: boolean }) {
  const { order, sales, math, shippingTaxMinor } = await evaluateRefund(db, orgId, input.idOrNumber, input, { lock, requireRefundable: true, requestId });
  // A refund by amount that names its shipping (Admin GraphQL refundCreate) or its lines: the shipping is checked on its own, against the shipping
  // other refund requests left (the request being run excluded, so a re-run does not refuse itself), and the lines against the rest of the amount,
  // as strictly as the money cap (lesson 40).
  // parseRefundBody moves the amount of a lined refund into transactions, so the amount stated is either one.
  const stated = input.amountMinor !== undefined ? BigInt(input.amountMinor) : math.explicitTransactionsTotalMinor;
  if (stated !== null && (input.shippingMinor !== undefined || input.refundLineItems?.length)) {
    const amount = stated;
    const shipping = BigInt(input.shippingMinor ?? 0);
    if (input.shippingMinor !== undefined) {
      if (!Number.isSafeInteger(input.shippingMinor) || input.shippingMinor < 0 || shipping > amount) throw new RefundError(400, "shippingMinor must be a whole number from 0 to amountMinor");
      const shippingLeft = await unrefundedShipping(db, order, requestId);
      if (shipping > shippingLeft) throw new RefundError(409, `order #${order.number} has ${order.currency} ${shippingLeft} (minor units) of shipping left to refund, not ${shipping}`);
    }
    if (input.refundLineItems?.length) {
      // A Shopify-shaped body names its shipping in `shipping`, not shippingMinor: the lines are worth the rest either way.
      const named = input.shippingMinor !== undefined ? shipping
        : namedShippingMinor(input as Record<string, unknown>, order, input.shipping?.fullRefund ? await unrefundedShipping(db, order, requestId) : 0n) ?? 0n;
      // The shipping named carries its share of the shipping tax, as the refund planner gives it (refund-calc.ts calculateRefundMath).
      const shippingTax = shippingTaxMinor ?? 0n;
      const before = subtractMinor(order.shippingMinor, math.maxShippingMinor);
      const namedTax = named > 0n && shippingTax > 0n && order.shippingMinor > 0n
        ? subtractMinor(share(shippingTax, sumMinor(before, named), order.shippingMinor), share(shippingTax, before, order.shippingMinor)) : 0n;
      const problem = await refundLinesProblem(db, order, input.refundLineItems, null, requestId);
      if (problem) throw new RefundError(409, `order #${order.number} cannot refund those lines: ${problem}`);
      // The units named are worth what the refund planner gives them, net and tax, after what earlier refunds took (calculateRefundMath): the one
      // valuation the quote and the booked refund use.
      const worth = sumMinor(named, namedTax, math.landedCostMinor, ...math.lines.map((l) => sumMinor(l.subtotalMinor, l.taxMinor)));
      if (amount > worth) {
        throw new RefundError(409, `order #${order.number} cannot refund those lines: the units named${named > 0n ? " and the shipping" : ""} are worth ${order.currency} ${worth} (minor units), not ${amount}`);
      }
    }
  }
  const finalAmountBig = !isShopifyRefundInput(input)
    ? BigInt(input.amountMinor!)
    : math.explicitTransactionsTotalMinor !== null
      ? math.explicitTransactionsTotalMinor
      : math.payableMinor;

  if (input.approvedAmountMinor !== undefined && BigInt(input.approvedAmountMinor) !== finalAmountBig) {
    throw refundError(409, "The refundable amount changed. Submit a new refund for approval", "amountMinor");
  }
  if (finalAmountBig < 1n) {
    throw refundError(400, "refund amount must be at least 1 minor unit");
  }
  if (finalAmountBig > math.maximumRefundableMinor) {
    throw new RefundError(409, `order #${order.number} has ${order.currency} ${math.maximumRefundableMinor} (minor units) left to refund, not ${finalAmountBig}`);
  }
  if (finalAmountBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw refundError(400, "refund amount exceeds the maximum supported value");
  }
  if (!opts?.skipTenderCheck && input.transactions?.some((t) => t.gateway !== undefined || t.parentId !== undefined)) {
    checkRequestedTenders(input.transactions, await tenderPlan(db, orgId, order, sales, finalAmountBig), order.currency);
  }
  return {
    order,
    sales,
    paymentIntent: order.providerPaymentId ?? order.stripePaymentIntentId,
    math,
    amountMinor: Number(finalAmountBig),
    amountMinorBig: finalAmountBig,
  };
}

/**
 * Each request among `ids` with its refunds: the one with its id, its later legs (ids derived from it), the rows its gift credits made, and the rows
 * a Base request is linked to.
 */
async function refundsOf(db: Queryable, order: OrderRow, ids: string[]): Promise<Map<string, { status: string; shippingMinor: bigint }[]>> {
  const out = new Map(ids.map((id) => [id, [] as { status: string; shippingMinor: bigint }[]]));
  if (!ids.length) return out;
  const rows = await db.select({ id: refunds.id, status: refunds.status, shippingMinor: refunds.shippingMinor, gift: refunds.giftTransactionId, base: refunds.baseRefundRequestId })
    .from(refunds).where(and(eq(refunds.orgId, order.orgId), eq(refunds.orderId, order.id)));
  if (!rows.length) return out;
  const gifts = await db.select({ id: paymentTransactions.id, request: paymentTransactions.providerEventId }).from(paymentTransactions)
    .where(and(eq(paymentTransactions.orgId, order.orgId), eq(paymentTransactions.orderId, order.id), eq(paymentTransactions.provider, "gift_card"), eq(paymentTransactions.kind, "refund")));
  for (const id of ids) {
    const own = new Set([id, ...Array.from({ length: rows.length }, (_, i) => legId(id, i + 1))]);
    const credits = new Set(gifts.filter(g => g.request === id).map(g => g.id));
    out.set(id, rows.filter(r => own.has(r.id) || r.base === id || (r.gift !== null && credits.has(r.gift))));
  }
  return out;
}

/**
 * The requests among `ids` whose refunds all ended failed (Stripe failed or canceled them after the request ran): they moved no money, so what they
 * named (shipping, units) is to refund again. A request with no refund yet, or with any refund pending or paid (an earlier Stripe leg, a gift card
 * share, a replacement card), has not ended, and neither has a Base request Base has not reported executed (refundsOf).
 */
async function endedFailed(db: Queryable, order: OrderRow, ids: string[], mine?: Map<string, { status: string }[]>): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const theirs = mine ?? await refundsOf(db, order, ids);
  // A Base request that Base has not reported executed keeps its reservation after a failed leg, as base-refund-reservation.ts legConsumes has it: Base may try again.
  const settled = new Set((await db.select({ id: govRequests.id }).from(govRequests)
    .where(and(eq(govRequests.orgId, order.orgId), inArray(govRequests.id, ids), sql`(${govRequests.executor} <> 'base' or ${govRequests.status} = 'executed')`))).map(r => r.id));
  return new Set(ids.filter(id => settled.has(id) && theirs.get(id)!.length && theirs.get(id)!.every(r => r.status === "failed")));
}

/**
 * The shipping a stored refund request names, in minor units, or null: `shippingMinor` (Admin GraphQL refundCreate), or Shopify's `shipping` input as
 * buildRefundParams stores it and parseStoredRefundParams reads it. A full refund of shipping names `fullLeft`: the shipping left when it is read.
 */
function namedShippingMinor(params: Record<string, unknown>, order: OrderRow, fullLeft: bigint): bigint | null {
  if (typeof params.shippingMinor === "number" && Number.isSafeInteger(params.shippingMinor)) return BigInt(params.shippingMinor);
  const shipping = params.shipping as RefundShippingInput | null | undefined;
  if (!shipping || typeof shipping !== "object") return null;
  if (typeof shipping.amountMinor === "number" && Number.isSafeInteger(shipping.amountMinor)) return BigInt(shipping.amountMinor);
  if (shipping.amount !== undefined) {
    try { return parseDecimalMinor(shipping.amount, order.currency, "shipping.amount", { allowZero: true }); } catch { return null; }
  }
  return shipping.fullRefund ? fullLeft : null;
}

/** The lines a stored refund request names: `refundLineItems` (REST, as parseStoredRefundParams reads it) or `lineItems` (Admin GraphQL). */
const namedLines = (params: Record<string, unknown>): unknown => params.refundLineItems ?? params.lineItems;

/** The order's shipping that no live refund request other than `requestId` named (namedShippingMinor); see endedFailed. */
export async function unrefundedShipping(db: Queryable, order: OrderRow, requestId?: string): Promise<bigint> {
  const named = await db.select({ id: govRequests.id, params: govRequests.params }).from(govRequests)
    .where(and(refundRequestsOn(order), requestId ? ne(govRequests.id, requestId) : undefined,
      sql`(${govRequests.params} -> 'shippingMinor' is not null or ${govRequests.params} -> 'shipping' is not null)`));
  const mine = await refundsOf(db, order, named.map(r => r.id));
  const dead = await endedFailed(db, order, named.map(r => r.id), mine);
  // A request with a refund pending or paid took the shipping its refunds booked, as the planner reads it (evaluateRefund refundedShipping), whatever
  // it named. Before that it holds what it names; a full refund of shipping, all that was left: at most the order's shipping.
  const taken = sumMinor(...named.filter(r => !dead.has(r.id)).map(r => {
    const live = mine.get(r.id)!.filter(x => x.status !== "failed");
    return live.length ? sumMinor(...live.map(x => x.shippingMinor)) : namedShippingMinor(r.params as Record<string, unknown>, order, order.shippingMinor) ?? 0n;
  }));
  const left = subtractMinor(order.shippingMinor, taken);
  return left > 0n ? left : 0n;
}

/**
 * Why the lines a refund names cannot be refunded for its amount, or null. Each line must be on the order, for no more units than it has left (what
 * it stands for now, less units returned and units named by earlier refund requests), and the amount, when given, no more than those units are worth.
 */
export async function refundLinesProblem(db: Queryable, order: OrderRow, items: RefundLineItem[], amountMinor: bigint | null, requestId?: string): Promise<string | null> {
  const wanted = new Map<string, number>();
  for (const item of items) {
    if (typeof item?.lineItemId !== "string" || !Number.isSafeInteger(item.quantity) || item.quantity < 1) return "each line needs a lineItemId and a quantity of at least 1";
    wanted.set(item.lineItemId.toLowerCase(), (wanted.get(item.lineItemId.toLowerCase()) ?? 0) + item.quantity);
  }
  const ids = [...wanted.keys()].filter(id => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id));
  const lines = ids.length ? await db.select().from(orderLines).where(and(eq(orderLines.orgId, order.orgId), eq(orderLines.orderId, order.id), inArray(orderLines.id, ids))) : [];
  const returned = await db.select({ lineId: returnLines.orderLineId, units: sql<number>`sum(${returnLines.quantity})::int` }).from(returnLines)
    .innerJoin(returns, and(eq(returns.orgId, returnLines.orgId), eq(returns.id, returnLines.returnId)))
    .where(and(eq(returnLines.orgId, order.orgId), eq(returnLines.orderId, order.id), claimsReturnedUnits)).groupBy(returnLines.orderLineId);
  const storedLines = sql`coalesce(${govRequests.params} -> 'refundLineItems', ${govRequests.params} -> 'lineItems')`;
  const earlier = await db.select({ id: govRequests.id, items: sql<unknown>`${storedLines}` }).from(govRequests)
    .where(and(refundRequestsOn(order), requestId ? ne(govRequests.id, requestId) : undefined, sql`jsonb_typeof(${storedLines}) = 'array'`));
  const dead = await endedFailed(db, order, earlier.map(r => r.id));
  const named = new Map<string, number>();
  for (const row of earlier.filter(r => !dead.has(r.id))) for (const item of row.items as RefundLineItem[]) {
    if (typeof item?.lineItemId === "string" && Number.isSafeInteger(item.quantity)) named.set(item.lineItemId.toLowerCase(), (named.get(item.lineItemId.toLowerCase()) ?? 0) + item.quantity);
  }
  let worth = 0n;
  for (const [id, units] of wanted) {
    const line = lines.find(l => l.id === id);
    if (!line) return `line ${id} is not on order #${order.number}`;
    const left = orderedQuantity(line) - (returned.find(r => r.lineId === id)?.units ?? 0) - (named.get(id) ?? 0);
    if (units > left) return `"${line.productTitle}" has ${Math.max(left, 0)} unit(s) left to refund, not ${units}`;
    worth = sumMinor(worth, lineValue(line, units));
  }
  if (amountMinor !== null && amountMinor > worth) return `the units named are worth ${order.currency} ${worth} (minor units), not ${amountMinor}`;
  return null;
}

/**
 * A refund that takes more than the credit and the paid money no edit has spent is accepted, as Shopify accepts any refund up to what the order
 * received: nothing is booked as owed, and the order is flagged with what it took and who made it. Called under the order's lock, before the
 * refund is booked.
 */
export async function flagRefundBeyondEdits(tx: Tx, order: OrderRow, amountMinor: bigint, what: string) {
  const room = await directRefundRoom(tx, order);
  const excess = subtractMinor(amountMinor, room.refundable);
  if (excess <= 0n) return;
  await flagRefundTax(tx, order.orgId, order.id, `${what} of ${order.currency} ${amountMinor} (minor units): refund exceeds what edits left: ${excess}. Edits spent ${room.spent} of the order's credit on items it keeps; nothing is booked as owed`);
}

/** Who made a request, for a flag: the person's name, or the kind of actor. */
async function requesterOf(db: Queryable, orgId: string, requestId: string) {
  const [row] = await db.select({ requester: govRequests.requester }).from(govRequests).where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, requestId)));
  const actor = row?.requester as { display?: string; kind?: string; id?: string } | undefined;
  return actor ? `${actor.display ?? actor.kind ?? "someone"}${actor.id ? ` (${actor.id})` : ""}` : "an unknown requester";
}

/**
 * Base runs its own refunds, so the request Commerce stores is the reservation. It is stored under the order's lock, as every other spender of the
 * order's money is (edits, payment links, refunds, returns), and after Base has answered: Base already holds it, so it cannot be refused here.
 * Of the credit the order had when Base was asked, what an edit spent before the refund was recorded is owed (a late refund), whatever lines it
 * names. What else it took beyond the order's credit and room books no debt, as a person's refund does (edit-balance.ts moneyTimeline). Both
 * are flagged with the amount and who asked, and lines it names that the order cannot refund are flagged too. Returns the flags to raise once
 * the request is stored.
 */
export async function lockForBaseRefund(tx: Tx, orgId: string, params: Record<string, unknown>) {
  const match = typeof params.idOrNumber === "string" ? orderRefMatch(params.idOrNumber) : undefined;
  if (!match) return null;
  const [order] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), match)).limit(1).for("update");
  if (!order || typeof params.returnId === "string" || typeof params.amountMinor !== "number") return null;
  const amount = params.amountMinor;
  // Base was asked outside the lock, so two requests can both have named the shipping that was left: the shipping left is read here, before this
  // request is stored (so it does not count itself), and a request that names more is flagged, as one that names lines the order cannot refund is.
  const namesShipping = params.shippingMinor !== undefined || params.shipping !== undefined;
  const shippingLeft = namesShipping ? await unrefundedShipping(tx, order) : 0n;
  const shipping = namedShippingMinor(params, order, shippingLeft) ?? 0n;
  const items = namedLines(params);
  const problem = items === undefined ? null
    : Array.isArray(items) ? await refundLinesProblem(tx, order, items as RefundLineItem[], BigInt(amount) > shipping ? subtractMinor(BigInt(amount), shipping) : 0n) : "lineItems is not a list";
  return async (requestId: string) => {
    if (shipping > shippingLeft) await flagRefundTax(tx, orgId, order.id, `Base refund request ${requestId} names ${order.currency} ${shipping} (minor units) of shipping, and ${shippingLeft} was left to refund: it is counted as a refund of the order`);
    if (problem) await flagRefundTax(tx, orgId, order.id, `Base refund request ${requestId} names lines this order cannot refund (${problem}): it is counted as a refund of the order`);
    const { owed, beyond, spent } = await baseRefundSpend(tx, order, requestId);
    if (!owed && !beyond) return;
    const what = `Base refund request ${requestId} by ${await requesterOf(tx, orgId, requestId)} of ${order.currency} ${amount} (minor units)`;
    if (owed > 0n) await flagRefundTax(tx, orgId, order.id, `${what} took credit that edits spent on items the order keeps after Base was asked: refund exceeds what edits left: ${owed} is owed`);
    if (beyond > 0n) await flagRefundTax(tx, orgId, order.id, `${what}: refund exceeds what edits left: ${beyond}. Edits spent ${spent} of the order's credit on items it keeps; nothing is booked as owed`);
  };
}

/** Where a refund went, for the result: each gift card credited, a replacement card made for a card that could not take its share, and the payment provider. */
export type Allocation = { tender: "gift_card" | "replacement_gift_card"; giftCardId: string; lastCharacters: string; amountMinor: string }
  | { tender: "store_credit"; amountMinor: string }
  /** `paymentIntent`: the payment this share returns to, when it is not the order's own. `refundId`: the leg's id, when it is not the request's. */
  | { tender: PaymentProviderId; amountMinor: string; paymentIntent?: string; refundId?: string };
export type RefundLegSummary = {
  refundId: string;
  provider: string;
  status: string;
  amountMinor: string;
};
export type OrderRefundPlanView = {
  requestId: string;
  refundIds: string[];
  legs: RefundLegSummary[];
  replacementGiftCardId: string | null;
  createdAt: string;
};
type Plan = { result: Record<string, unknown>; stripeMinor: bigint };

const PAYMENT_TENDERS: ReadonlySet<string> = new Set<PaymentProviderId>(["stripe", "braintree", "adyen", "nmi", "authorizenet", "paypal"]);
const isGatewayOrder = (order: Pick<OrderRow, "paymentProvider">) => Boolean(order.paymentProvider && order.paymentProvider !== "stripe");

const nonEmptyTrimmed = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

const numericMinorString = (value: unknown): string | null => {
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return value.trim();
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
};

function parsePlanLegs(raw: unknown): RefundLegSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: RefundLegSummary[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const refundId = nonEmptyTrimmed(rec.refundId);
    const provider = nonEmptyTrimmed(rec.provider);
    const status = nonEmptyTrimmed(rec.status);
    const amountMinor = numericMinorString(rec.amountMinor);
    if (!refundId || !provider || !status || amountMinor === null) continue;
    out.push({ refundId, provider, status, amountMinor });
  }
  return out;
}

function parsePlanRefundIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const id = nonEmptyTrimmed(item);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Projects only structured, non-personal settlement metadata from a stored refund plan row. */
export function projectRefundPlanView(row: {
  requestId: string;
  result: Record<string, unknown>;
  replacementGiftCardId: string | null;
  createdAt: Date;
}): OrderRefundPlanView {
  const result = row.result && typeof row.result === "object" && !Array.isArray(row.result) ? row.result : {};
  const refundObj =
    result.refund && typeof result.refund === "object" && !Array.isArray(result.refund)
      ? (result.refund as Record<string, unknown>)
      : null;

  let legs = parsePlanLegs(Array.isArray(result.legs) ? result.legs : refundObj?.legs);
  const rawIds = parsePlanRefundIds(Array.isArray(result.refundIds) ? result.refundIds : refundObj?.refundIds);
  const refundIds: string[] = [...rawIds];

  // Legacy plans predating result.legs / result.refundIds still record every provider split in result.allocation.
  if (legs.length === 0 && refundIds.length === 0 && Array.isArray(result.allocation)) {
    const legacyLegs: RefundLegSummary[] = [];
    for (const entry of result.allocation) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const tender = nonEmptyTrimmed(rec.tender);
      const amountMinor = numericMinorString(rec.amountMinor);
      if (!tender || !PAYMENT_TENDERS.has(tender) || amountMinor === null) continue;
      const id = nonEmptyTrimmed(rec.refundId) ?? row.requestId;
      legacyLegs.push({ refundId: id, provider: tender, status: "pending", amountMinor });
    }
    legs = legacyLegs;
  }

  for (const leg of legs) {
    if (!refundIds.includes(leg.refundId)) refundIds.push(leg.refundId);
  }

  return {
    requestId: row.requestId,
    refundIds,
    legs,
    replacementGiftCardId: row.replacementGiftCardId ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

const TERMINAL_FAILED_GOV_STATUSES = ["failed", "rejected", "expired", "closed"] as const;

/** Authoritative planned refund legs for an order, used by Admin recovery instead of guessing derived IDs. */
export async function refundPlansForOrder(db: Queryable, orgId: string, orderId: string): Promise<OrderRefundPlanView[]> {
  const rows = await db
    .select({
      requestId: refundPlans.requestId,
      result: refundPlans.result,
      replacementGiftCardId: refundPlans.replacementGiftCardId,
      createdAt: refundPlans.createdAt,
    })
    .from(refundPlans)
    .leftJoin(
      govRequests,
      and(eq(govRequests.orgId, refundPlans.orgId), eq(govRequests.id, refundPlans.requestId)),
    )
    .where(and(
      eq(refundPlans.orgId, orgId),
      eq(refundPlans.orderId, orderId),
      or(isNull(govRequests.status), notInArray(govRequests.status, [...TERMINAL_FAILED_GOV_STATUSES])),
    ))
    .orderBy(asc(refundPlans.createdAt), asc(refundPlans.requestId));
  return rows.map(projectRefundPlanView);
}

function aggregateRefundLegStatus(
  legs: readonly RefundLegSummary[],
  settled: readonly { id: string; status: string | null }[],
): string | null {
  if (legs.some((leg) => leg.status === "failed")) return "failed";
  if (legs.length === 1 && settled.length === 1) return settled[0].status;
  if (legs.length > 0 && legs.every((leg) => leg.status === "succeeded")) return "succeeded";
  return "pending";
}

/** One gift credit of a refund: the card's ledger entry, the refund transaction and the refund row, in the caller's transaction. */
async function creditGift(
  tx: Tx,
  order: OrderRow,
  card: GiftCard,
  amount: bigint,
  split: ReturnType<typeof splitRefundRows>[number],
  requestId: string,
  reason: string | null,
  source: { returnId?: string; returnTaxCredits?: ReturnTaxCredit[] } = {},
) {
  const entry = await postGiftEntry(tx, card, "refund", amount, "gov_request", requestId);
  const id = randomUUIDv7();
  await tx.insert(paymentTransactions).values({
    orgId: order.orgId, orderId: order.id, id, kind: "refund", status: "succeeded", provider: "gift_card",
    giftCardId: card.id, amountMinor: amount, currency: order.currency, stripeObjectId: entry.id, providerEventId: requestId,
  });
  await tx.insert(refunds).values({
    ...taxColumns(order),
    orgId: order.orgId, orderId: order.id, id: entry.id, giftTransactionId: id,
    amountMinor: amount, ...split, reason, status: "succeeded", createdAt: new Date(), ...source,
  });
  return { card, amount, refundId: entry.id };
}

/** The id of a request's later Stripe legs: stable, so a re-run finds the rows and the refunds it made. A uuid, as the id of a refund row is. */
const legId = (requestId: string, index: number): string => {
  const h = createHash("sha256").update(`${requestId}:leg:${index}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

type StripeLeg = { id: string; paymentIntent: string; amountMinor: bigint };
/** The payment provider legs of a stored plan. A plan made before legs existed has one, against the order's own payment intent, under the request id. */
const legsOf = (plan: Plan, requestId: string, order: OrderRow): StripeLeg[] => (plan.result.allocation as Allocation[])
  .filter((a): a is Extract<Allocation, { tender: PaymentProviderId }> => PAYMENT_TENDERS.has(a.tender))
  .map((a) => ({ id: a.refundId ?? requestId, paymentIntent: a.paymentIntent ?? order.providerPaymentId ?? order.stripePaymentIntentId ?? "", amountMinor: BigInt(a.amountMinor) }));

const readPlan = async (q: Queryable, order: OrderRow, requestId: string): Promise<Plan | undefined> => {
  const [row] = await q.select().from(refundPlans).where(and(eq(refundPlans.orgId, order.orgId), eq(refundPlans.requestId, requestId)));
  if (!row) return undefined;
  if (row.orderId !== order.id || !routeMatches(order, row)) throw new RefundError(409, "The refund plan does not match this order.");
  const stripeMinor = row.providerMinor ?? row.stripeMinor;
  if (stripeMinor === null) throw new RefundError(409, "The refund plan has no payment amount.");
  return { result: row.result, stripeMinor };
};

type Sale = Awaited<ReturnType<typeof checkRefund>>["sales"][number];
type Unusable = { card: GiftCard; available: bigint; why: "disabled" | "expired" };

/**
 * How a refund divides over the gift cards that paid for the order, in the order of the sales: each active card takes back up to what it paid and was not yet given back. A card that is
 * disabled or expired cannot take money back; its share goes to Stripe, as far as Stripe can still refund, and the rest to a replacement card. `cardOf` reads a card (locked, when the
 * caller writes). Nothing is written here, so a refusal made from it moves no money.
 */
async function splitGiftShare(q: Queryable, order: OrderRow, amountMinor: bigint, sales: Sale[], cardOf: (id: string) => Promise<GiftCard>) {
  const credits = await q.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, order.orgId),
    eq(paymentTransactions.orderId, order.id), eq(paymentTransactions.provider, "gift_card"), eq(paymentTransactions.kind, "refund")));
  let remaining = amountMinor;
  const gifts: { card: GiftCard; amount: bigint }[] = [];
  const unusable: Unusable[] = [];
  for (const sale of sales) {
    const paidBack = credits.filter(r => r.giftCardId === sale.giftCardId).reduce((sum, r) => sum + r.amountMinor, 0n);
    const available = sale.amountMinor - paidBack;
    if (available <= 0n) continue;
    const card = await cardOf(sale.giftCardId!);
    if (card.status !== "active" || (card.expiresAt && card.expiresAt <= new Date())) {
      unusable.push({ card, available, why: card.status !== "active" ? "disabled" : "expired" });
      continue;
    }
    const amount = remaining < available ? remaining : available;
    if (amount <= 0n) continue;
    remaining -= amount;
    gifts.push({ card, amount });
  }
  return { gifts, unusable, remaining };
}

/** What goes to Stripe and what to a replacement card, when an unusable card leaves `remaining` to place. Throws when the original tenders cannot take it. */
async function placeUnusableShare(q: Queryable, order: OrderRow, unusable: Unusable[], remaining: bigint): Promise<{ toStripe: bigint; rest: bigint }> {
  const stripeLeft = totalRoom(await refundLegs(q, order));
  const toStripe = remaining < stripeLeft ? remaining : stripeLeft > 0n ? stripeLeft : 0n;
  const rest = remaining - toStripe;
  if (rest > unusable.reduce((sum, u) => sum + u.available, 0n)) throw new RefundError(409, "This refund cannot be paid back to the original tenders.");
  return { toStripe, rest };
}

/**
 * A replacement gift card's code is a bearer credential for money the shop owes the customer, shown once to the person who makes the refund. An agent key without customer_pii may not
 * be shown it, and no route would show it later, so a refund that would make such a card is refused for that key, before any money moves: the customer's money would otherwise sit on a
 * card nobody can use. `mayReadPersonalData` is the requester's right (a credential at the route, the key's scopes in the executor).
 */
export const REPLACEMENT_CARD_REFUSAL = "This refund would put part of the money on a new gift card, because a gift card that paid for the order cannot take it back. The new card's code is shown only to a person, so a person must make this refund.";
/**
 * Where the code of a replacement card is shown. Shopify's refundCreate answer (RefundCreatePayload: order, refund, userErrors) has no field for a gift card code, and a code shown nowhere
 * would leave the customer's money on a card nobody can use. So Admin GraphQL does not make a refund that would make a replacement card, for anyone: it points to the admin route, whose answer
 * carries the code once. This keeps Shopify's schema as it is, where a new field on the payload would depart from it (docs/admin-graphql.md, departure 9).
 * `onGraphql` is the surface the request came by; the executor checks it again, so a request the route let through (a card disabled since) is stopped before money moves.
 */
export const replacementCardRefusalOnGraphql = (orgId: string, input: RefundInput) =>
  `This refund would put part of the money on a new gift card, because a gift card that paid for the order cannot take it back. The new card's code is shown once, to a person, in the answer of the admin route POST /admin/v1/orgs/${orgId}/orders/${input.idOrNumber}/refunds, and Admin GraphQL has no place for it, so a person must make this refund there.`;
const replacementRefusal = (mayReadPersonalData: boolean, onGraphql: boolean, orgId: string, input: RefundInput) => {
  const message = onGraphql ? replacementCardRefusalOnGraphql(orgId, input) : REPLACEMENT_CARD_REFUSAL;
  return mayReadPersonalData ? refundError(409, message, null, "CONFLICT") : refundError(403, message, null, "ACCESS_DENIED");
};

/** The route's check, from a read of the order: refuses a requester who may not read personal data (or any requester on Admin GraphQL) when the refund would make a replacement card. Call before `checkRefund` so replacement-card refusals precede tender mismatches. */
export async function refuseReplacementCard(q: Queryable, orgId: string, input: RefundInput, mayReadPersonalData: boolean, onGraphql = false, requestId?: string): Promise<void> {
  if (mayReadPersonalData && !onGraphql) return;
  const { order, sales, amountMinorBig } = await checkRefund(q, orgId, input, false, requestId, { skipTenderCheck: true });
  const { unusable, remaining } = await splitGiftShare(q, order, amountMinorBig, sales, async (id) => {
    const [card] = await q.select().from(giftCards).where(and(eq(giftCards.orgId, orgId), eq(giftCards.id, id)));
    return card!;
  });
  if (unusable.length && remaining > 0n && (await placeUnusableShare(q, order, unusable, remaining)).rest > 0n) throw replacementRefusal(mayReadPersonalData, onGraphql, orgId, input);
}

async function resolveRefundGateway(
  tx: Tx,
  db: Db,
  orgId: string,
  order: OrderRow,
  registry?: CheckoutDeps["registry"],
): Promise<PaymentGatewayPort> {
  const provider = order.paymentProvider;
  const { providerAccountId: accountId, merchantAccountId, currency } = order;
  const targetId = provider === "paypal" ? order.providerChargeId : order.providerPaymentId;
  if (!provider || provider === "stripe" || !accountId || !merchantAccountId || !order.providerPaymentId || !targetId) {
    throw new RefundError(409, provider === "paypal" ? "PayPal capture unavailable" : `${provider ?? "Payment"} refund route unavailable`);
  }
  const [account] = await tx.select({ live: paymentAccounts.live }).from(paymentAccounts)
    .where(and(eq(paymentAccounts.orgId, orgId), eq(paymentAccounts.id, accountId), eq(paymentAccounts.paymentProvider, provider)));
  if (!account) throw new RefundError(409, provider === "paypal" ? "PayPal capture unavailable" : "Original payment account unavailable");
  const route = { orgId, accountId, merchantAccountId, live: account.live, paymentProvider: provider };
  const gateway = registry?.(orgId, { db, route, currency }).get(merchantAccountId);
  if (!gateway || gateway.route.orgId !== orgId || gateway.route.paymentProvider !== provider || gateway.route.live !== account.live ||
    gateway.route.accountId !== accountId || gateway.route.merchantAccountId !== merchantAccountId) {
    throw new RefundError(409, provider === "paypal" ? "Original PayPal account unavailable" : `Original ${provider} account unavailable`);
  }
  return gateway;
}

/** Step 1. Commits the gift credits, the pending provider refund, refund lines and the plan together; a request that already did so returns its plan. */
async function commitPlan(db: Db, orgId: string, requestId: string, input: RefundRequestInput, mayReadPersonalData: boolean, onGraphql: boolean, stripe: StripePort | undefined, registry?: CheckoutDeps["registry"]): Promise<{ plan: Plan; resumed: boolean; gateway?: PaymentGatewayPort }> {
  return withTx(db, async (tx) => {
    const [locked] = await tx.select().from(orders)
      .where(and(eq(orders.orgId, orgId), orderRefMatch(input.idOrNumber) ?? sql`false`)).for("update");
    let gateway: PaymentGatewayPort | undefined;
    if (locked && isGatewayOrder(locked)) {
      gateway = await resolveRefundGateway(tx, db, orgId, locked, registry);
    } else if (locked && locked.paymentProvider === "stripe") {
      if (!stripe) throw new RefundError(409, "Original payment account unavailable");
      await assertStripeRoute(tx, orgId, locked);
    } else if (locked && (locked.providerAccountId || locked.merchantAccountId)) {
      await assertStripeRoute(tx, orgId, locked);
    }
    const stored = locked && await readPlan(tx, locked, requestId);
    if (stored) {
      if (!gateway && stored.stripeMinor > 0n) {
        if (!stripe) throw new RefundError(409, "Original payment account unavailable");
        await assertStripeRoute(tx, orgId, locked);
      }
      return { plan: stored, resumed: true, gateway };
    }
    if ((!mayReadPersonalData || onGraphql) && input.transactions?.some((t) => t.gateway !== undefined || t.parentId !== undefined)) {
      await refuseReplacementCard(tx, orgId, input, mayReadPersonalData, onGraphql, requestId);
    }
    const { order, sales, math, amountMinor, amountMinorBig } = await checkRefund(tx, orgId, input, true, requestId);
    if (!input.returnId && !input.refundLineItems?.length) await flagRefundBeyondEdits(tx, order, amountMinorBig, `Refund ${requestId} by ${await requesterOf(tx, orgId, requestId)}`);
    let processedReturn;
    if (input.processing) {
      if (input.returnId !== input.processing.plan.id) throw new RefundError(409, "Return does not match this refund.");
      processedReturn = await processReturn(tx, orgId, input.processing.plan, requestId, input.processing.app, true);
    }
    const returned = input.returnId ? await creditsForReturn(tx, orgId, order.id, input.returnId, requestId, amountMinorBig) : undefined;
    const sourceFor = (amount: bigint, matches: (c: ReturnTaxCredit) => boolean) => returned
      ? { returnId: input.returnId, returnTaxCredits: takeReturnCredits(returned, amount, matches) } : {};
    const { gifts: giftSteps, unusable, remaining: afterGifts } = await splitGiftShare(tx, order, amountMinorBig, sales, id => lockCard(tx, orgId, id));
    const storeCreditRoom = afterGifts > 0n ? await storeCreditRefundable(tx, orgId, order) : null;
    const storeCreditAmount = storeCreditRoom?.usable && storeCreditRoom.availableMinor > 0n
      ? (afterGifts < storeCreditRoom.availableMinor ? afterGifts : storeCreditRoom.availableMinor)
      : 0n;
    const afterStoreCredit = subtractMinor(afterGifts, storeCreditAmount);
    const redirects = unusable.length > 0 && afterStoreCredit > 0n;
    const { toStripe: remaining, rest: replacementAmount } = redirects
      ? await placeUnusableShare(tx, order, unusable, afterStoreCredit)
      : { toStripe: afterStoreCredit, rest: 0n };
    if (replacementAmount > 0n && (!mayReadPersonalData || onGraphql)) throw replacementRefusal(mayReadPersonalData, onGraphql, orgId, input);
    if (!gateway && remaining > 0n) {
      if (!stripe) throw new RefundError(409, "Original payment account unavailable");
      await assertStripeRoute(tx, orgId, locked);
    }
    const stripeLegs = remaining > 0n ? await allocateOrderRefund(tx, order, remaining, returned) : { legs: [], rest: 0n };
    if (remaining > 0n && !stripeLegs.legs.length) {
      if (storeCreditRoom && !storeCreditRoom.usable) {
        throw new RefundError(409, "Store credit cannot be refunded to an erased customer account.");
      }
      throw new RefundError(409, "No Stripe charge is available for the remaining refund.");
    }
    if (stripeLegs.rest > 0n) {
      throw new RefundError(409, `${stripeLegs.rest} (minor units) of this refund cannot go back through Stripe: it was paid another way (cash or a bank transfer), or Stripe already holds less on this order. Refund that part by hand`);
    }

    const rowAmounts: bigint[] = [
      ...giftSteps.map((g) => g.amount),
      ...(storeCreditAmount > 0n ? [storeCreditAmount] : []),
      ...(replacementAmount > 0n ? [replacementAmount] : []),
      ...stripeLegs.legs.map((l) => l.amountMinor),
    ];
    const rowSplits = splitRefundRows(rowAmounts, math.shippingMinor, math.totalTaxMinor, math);
    const effectiveShippingMinor = rowSplits.reduce((s, r) => s + r.shippingMinor, 0n);
    const effectiveTaxMinor = rowSplits.reduce((s, r) => s + r.taxMinor, 0n);
    const effectiveShippingTaxMinor = math.shippingTaxMinor < effectiveTaxMinor ? math.shippingTaxMinor : effectiveTaxMinor;
    const effectiveNote = effectiveNoteOf(input);

    const available = subtractMinor(amountMinorBig - effectiveShippingMinor - effectiveTaxMinor, math.landedCostMinor);
    const merchandise = available < math.subtotalMinor ? available : math.subtotalMinor;
    const lineTax = math.totalTaxMinor - math.shippingTaxMinor;
    const paidLineTax = effectiveTaxMinor - effectiveShippingTaxMinor;
    let subtotal = 0n;
    let tax = 0n;
    const paidLines = math.lines.map((line) => {
      const amountMinor = share(merchandise, subtotal + line.subtotalMinor, math.subtotalMinor)
        - share(merchandise, subtotal, math.subtotalMinor);
      const taxMinor = share(paidLineTax, tax + line.taxMinor, lineTax) - share(paidLineTax, tax, lineTax);
      subtotal += line.subtotalMinor;
      tax += line.taxMinor;
      return { ...line, amountMinor, taxMinor };
    });

    let splitIdx = 0;
    let refunded = order.refundedMinor;
    let firstGiftRefundId: string | null = null;
    const allocation: Allocation[] = [];
    const plannedLegs: RefundLegSummary[] = [];

    for (const step of giftSteps) {
      const split = rowSplits[splitIdx++];
      refunded += step.amount;
      const done = await creditGift(
        tx, order, step.card, step.amount, split,
        requestId, effectiveNote, sourceFor(step.amount, c => c.sourceEditId === null),
      );
      if (firstGiftRefundId === null) firstGiftRefundId = done.refundId;
      allocation.push({ tender: "gift_card", giftCardId: step.card.id, lastCharacters: step.card.lastCharacters, amountMinor: String(step.amount) });
      plannedLegs.push({ refundId: done.refundId, provider: "gift_card", status: "succeeded", amountMinor: String(step.amount) });
    }

    if (storeCreditAmount > 0n) {
      const split = rowSplits[splitIdx++];
      const now = new Date();
      const [cust] = order.customerId
        ? await tx.select({ id: customers.id, legacyId: customers.legacyId, redactedAt: customers.redactedAt }).from(customers)
          .where(and(eq(customers.orgId, orgId), eq(customers.id, order.customerId))).for("update")
        : [];
      if (!cust || cust.redactedAt) throw new RefundError(409, "Store credit cannot be refunded to an erased customer account.");
      const entryId = randomUUIDv7();
      const txId = randomUUIDv7();
      await tx.insert(storeCreditEntries).values({
        orgId, id: entryId, customerId: cust.id, currency: order.currency, kind: "credit",
        amountMinor: storeCreditAmount, expiresAt: null, creditId: null, requestId: `refund:${requestId}`, createdAt: now,
      });
      await tx.insert(paymentTransactions).values({
        orgId, orderId: order.id, id: txId, kind: "refund", status: "succeeded", provider: "store_credit",
        amountMinor: storeCreditAmount, currency: order.currency, stripeObjectId: entryId, providerEventId: requestId, createdAt: now,
      });
      await tx.insert(refunds).values({
        ...taxColumns(order),
        orgId, orderId: order.id, id: entryId, giftTransactionId: txId,
        amountMinor: storeCreditAmount, ...split, reason: effectiveNote, status: "succeeded", createdAt: now,
        ...sourceFor(storeCreditAmount, c => c.sourceEditId === null),
      });
      const afterBal = await availableStoreCreditLots(tx, orgId, cust.id, order.currency, now);
      await queueCustomerEvent(tx, orgId, "store_credit/credit", {
        customer_id: Number(cust.legacyId), admin_graphql_api_id: gid("Customer", cust.legacyId),
        entry_id: entryId, currency: order.currency, amount: money(storeCreditAmount, order.currency).amount,
        balance: money(afterBal.balanceMinor, order.currency).amount, expires_at: null, order_id: order.id,
      });
      refunded = sumMinor(refunded, storeCreditAmount);
      if (firstGiftRefundId === null) firstGiftRefundId = entryId;
      allocation.push({ tender: "store_credit", amountMinor: String(storeCreditAmount) });
      plannedLegs.push({ refundId: entryId, provider: "store_credit", status: "succeeded", amountMinor: String(storeCreditAmount) });
    }

    let replacement: { card: GiftCard } | undefined;
    if (replacementAmount > 0n) {
      const split = rowSplits[splitIdx++];
      const names = unusable.map((u) => `····${u.card.lastCharacters}`).join(", ");
      replacement = await issueGiftCard(tx, orgId, {
        initialMinor: Number(replacementAmount), currency: order.currency, codeSha256: null, lastCharacters: null, expiresAt: null,
        note: `Refund of order #${order.number} in place of ${names}, which cannot take it back`,
      }, "refund", requestId);
      const txId = randomUUIDv7();
      const replRefundId = randomUUIDv7();
      refunded += replacementAmount;
      await tx.insert(paymentTransactions).values({
        orgId, orderId: order.id, id: txId, kind: "refund", status: "succeeded", provider: "gift_card",
        giftCardId: replacement.card.id, amountMinor: replacementAmount, currency: order.currency,
        stripeObjectId: replacement.card.id, providerEventId: requestId,
      });
      await tx.insert(refunds).values({
        ...taxColumns(order),
        orgId, orderId: order.id, id: replRefundId, giftTransactionId: txId,
        amountMinor: replacementAmount, ...split,
        reason: effectiveNote, status: "succeeded", createdAt: new Date(), ...sourceFor(replacementAmount, c => c.sourceEditId === null),
      });
      if (firstGiftRefundId === null) firstGiftRefundId = replRefundId;
      allocation.push({ tender: "replacement_gift_card", giftCardId: replacement.card.id, lastCharacters: replacement.card.lastCharacters, amountMinor: String(replacementAmount) });
      plannedLegs.push({ refundId: replRefundId, provider: "replacement_gift_card", status: "succeeded", amountMinor: String(replacementAmount) });
    }

    if (remaining > 0n) {
      const payments = returned ? await tx.select({ intent: paymentTransactions.providerPaymentId, edits: paymentTransactions.editAllocations })
        .from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id), eq(paymentTransactions.kind, "sale"))) : [];
      for (const [i, leg] of stripeLegs.legs.entries()) {
        const split = rowSplits[splitIdx++];
        const id = i === 0 ? requestId : legId(requestId, i);
        const providerName = order.paymentProvider ?? "stripe";
        await tx.insert(refunds).values({
          ...taxColumns(order),
          orgId, orderId: order.id, id, amountMinor: leg.amountMinor,
          ...routeColumns(order), providerPaymentId: leg.paymentIntent,
          ...split,
          reason: effectiveNote, status: "pending", createdAt: new Date(), paymentIntent: leg.own ? null : leg.paymentIntent,
          ...sourceFor(leg.amountMinor, c => leg.own ? c.sourceEditId === null : !!(c.sourceEditId && payments.find(p => p.intent === leg.paymentIntent)?.edits?.[c.sourceEditId])),
        });
        allocation.push({ tender: providerName, amountMinor: String(leg.amountMinor), ...(i > 0 ? { refundId: id } : {}), ...(leg.own ? {} : { paymentIntent: leg.paymentIntent }) });
        plannedLegs.push({ refundId: id, provider: providerName, status: "pending", amountMinor: String(leg.amountMinor) });
      }
    }

    if (math.lines.length > 0) {
      const lineOwnerRefundId = remaining > 0n ? requestId : firstGiftRefundId!;
      if (math.drawback) await prepareLandedCostDrawback(tx, order, lineOwnerRefundId, math.drawback);
      await tx.insert(refundLines).values(paidLines.map((l) => ({
        orgId,
        refundId: lineOwnerRefundId,
        orderId: order.id,
        orderLineId: l.lineItemId,
        quantity: l.quantity,
        amountMinor: l.amountMinor,
        subtotalMinor: l.subtotalMinor,
        taxMinor: l.taxMinor,
        restock: l.restockType !== "NO_RESTOCK",
        restockType: l.restockType,
        locationId: l.locationId,
      })));
    }

    // A partial refund by item on a taxed order: Stripe's split of the tax over lines and shipping is not documented, so a mixed-rate order is flagged (orders/tax-split-flag.ts).
    if (math.lines.length > 0) await flagUnverifiedTaxSplit(tx, order, isPartialRefund(order.capturedMinor, order.refundedMinor, amountMinorBig));
    if (remaining === 0n) await disableRefundedProductCards(tx, orgId, order.id, refunded === order.capturedMinor);
    const credited = refunded - order.refundedMinor;
    // Only money paid back now changes the order. A Stripe share is counted when Stripe's refund is booked (step 3), so a refund that is all Stripe
    // leaves a paid order paid until then, and paid if Stripe refuses it.
    if (credited > 0n) {
      await tx.update(orders).set({
        refundedMinor: refunded, financialStatus: refunded === order.capturedMinor ? "refunded" : "partially_refunded",
        updatedAt: sql`now()`, version: order.version + 1,
      }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
    }

    const restockPlan: RefundRestockEntry[] = math.lines
      .filter((l): l is typeof l & { restockType: "RETURN" | "CANCEL" } => l.restockType !== "NO_RESTOCK")
      .map((l) => ({ orderLineId: l.lineItemId, quantity: l.quantity, restockType: l.restockType, locationId: l.locationId }));

    const redirected = (redirects ? unusable : []).map((u) => ({
      giftCardId: u.card.id, lastCharacters: u.card.lastCharacters, reason: u.why, refundableMinor: String(u.available),
      decision: `Gift card ····${u.card.lastCharacters} is ${u.why} and cannot take money back: ${replacement ? `its share went to ${remaining > 0n ? "Stripe and then to " : ""}a replacement gift card` : "its share went to Stripe"}.`,
    }));

    const hasShipping = input.shipping !== undefined || effectiveShippingMinor > 0n;
    const plannedRefundIds = plannedLegs.map((leg) => leg.refundId);
    const result: Record<string, unknown> = {
      ...(processedReturn ? { processedReturn } : {}),
      refund: {
        id: requestId,
        status: remaining > 0n ? "pending" : "succeeded",
        refundIds: plannedRefundIds,
        legs: plannedLegs,
        amountMinor,
        shippingMinor: String(effectiveShippingMinor),
        ...(order.landedCostMode === "ddp" ? landedAmounts(math) : {}),
        taxMinor: String(effectiveTaxMinor),
        currency: order.currency,
        note: effectiveNote,
      },
      refundIds: plannedRefundIds,
      legs: plannedLegs,
      order: { id: order.id, number: order.number },
      allocation,
      ...(redirected.length ? { redirected } : {}),
      ...(math.lines.length ? {
        refundLineItems: paidLines.map((l) => ({
          lineItemId: l.lineItemId,
          quantity: l.quantity,
          restockType: l.restockType,
          locationId: l.locationId,
          subtotalMinor: String(l.subtotalMinor),
          ...(l.amountMinor === l.subtotalMinor ? {} : { amountMinor: String(l.amountMinor) }),
          taxMinor: String(l.taxMinor),
        })),
      } : {}),
      ...(hasShipping ? {
        shipping: {
          amountMinor: String(effectiveShippingMinor),
          taxMinor: String(effectiveShippingTaxMinor),
        },
      } : {}),
    };

    const restockNow = remaining === 0n && restockPlan.length > 0;
    await tx.insert(refundPlans).values({
      orgId, requestId, orderId: order.id, committedMinor: credited, stripeMinor: remaining,
      ...routeColumns(order), providerMinor: remaining,
      result, replacementGiftCardId: replacement?.card.id ?? null,
      restocked: remaining === 0n || restockPlan.length === 0,
      restockPlan,
    });
    if (restockNow) {
      const [freshOrder] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
      await executeRestockInTx(tx, orgId, freshOrder, requestId, restockPlan);
    }
    // A refund with no Stripe share is made now. One with a Stripe share is made once Stripe accepts it (refundOrder).
    if (remaining === 0n) await queueRequestRefundCreated(tx, order, requestId, input.notify);

    return { plan: { result, stripeMinor: remaining }, resumed: false, gateway };
  });
}

async function findRefund(stripe: StripePort, paymentIntent: string, requestId: string) {
  for await (const r of stripe.listRefunds({ payment_intent: paymentIntent, limit: 100 }, STRIPE_CLIENT_CALL)) {
    if (r.metadata?.governance_request_id === requestId) return { id: r.id, status: r.status, amount: r.amount };
  }
  return undefined;
}

async function settleGatewayLeg(db: Db, gateway: PaymentGatewayPort, order: OrderRow, leg: StripeLeg, resumed: boolean) {
  const { settleDirectRefund } = await import("../payments/braintree-settlement.ts");
  const provider = gateway.route.paymentProvider;
  const label = provider === "paypal" ? "PayPal" : provider === "braintree" ? "Braintree" : provider === "adyen" ? "Adyen"
    : provider === "nmi" ? "NMI" : provider === "authorizenet" ? "Authorize.Net" : provider;
  const { orgId, providerPaymentId: paymentId, currency } = order;
  const targetId = provider === "paypal" ? order.providerChargeId : paymentId;
  const filter = and(eq(refunds.orgId, orgId), eq(refunds.orderId, order.id), eq(refunds.id, leg.id));
  const [intent] = await db.select().from(refunds).where(filter);
  if (!targetId || !paymentId || !intent || !routeMatches(order, intent) || intent.providerPaymentId !== paymentId ||
    leg.paymentIntent !== paymentId || intent.amountMinor !== leg.amountMinor) throw new RefundError(409, `${label} refund route mismatch`);
  if (intent.status === "failed") throw new RefundError(409, `${label} declined the refund`);
  if (intent.providerRefundId) return { id: intent.providerRefundId, status: intent.status };
  let resolved: Refund | undefined;
  if (resumed) {
    const found = await gateway.findOperation(leg.id, { retries: 0, timeoutMs: 10000 });
    if (!found.ok) throw new RefundError(502, `${label} refund unconfirmed. Retry with the same Idempotency-Key.`, true);
    if (found.value && "status" in found.value) resolved = found.value;
  }
  if (!resolved) {
    if (provider === "paypal" && Date.now() - intent.createdAt.getTime() > 5 * 3600_000)
      throw new RefundError(502, "The PayPal refund needs reconciliation before another attempt.", true);
    const result = await gateway.refund({ key: leg.id, paymentId: targetId, amount: { minor: leg.amountMinor, currency } },
      { retries: 0, timeoutMs: 10000 });
    if (!result.ok) {
      const error = result.error;
      if (error.kind === "retryable" || (error.kind === "provider" ? error.unknown : !error.final))
        throw new RefundError(502, `${label} refund unconfirmed. Retry with the same Idempotency-Key.`, true);
      await withTx(db, async tx => {
        const [lockedOrder] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).for("update");
        await tx.update(refunds).set({ status: "failed" }).where(and(filter, isNull(refunds.providerRefundId)));
        if (lockedOrder) {
          const [hadCancel] = await tx.select({ id: refundLines.orderLineId }).from(refundLines).where(and(
            eq(refundLines.orgId, orgId), eq(refundLines.orderId, order.id), eq(refundLines.restockType, "CANCEL"), eq(refundLines.refundId, leg.id),
          )).limit(1);
          if (hadCancel) await refreshFulfillmentState(tx, lockedOrder, new Date());
        }
      }, { orgId });
      throw new RefundError(409, `${label} declined the refund`);
    }
    resolved = result.value;
  }
  const { id, status, amount } = resolved;
  if (!id || resolved.paymentId !== targetId || amount.currency !== currency || amount.minor !== leg.amountMinor)
    throw new RefundError(502, `${label} refund response mismatch`, true);
  await withTx(db, async tx => {
    await tx.select({ id: orders.id }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).for("update");
    const [bound] = await tx.update(refunds).set({ providerRefundId: id }).where(and(filter,
      sql`(${refunds.providerRefundId} is null or ${refunds.providerRefundId} = ${id})`)).returning();
    if (!bound) throw new RefundError(502, `${label} refund binding changed`, true);
    const now = new Date();
    if (status !== "pending") {
      await settleDirectRefund(tx, { kind: "refund", route: gateway.route, version: 1,
        eventId: leg.id, occurredAt: now.toISOString(), providerPaymentId: paymentId, providerRefundId: id,
        refund: { id, status, amount, paymentId } }, now);
      if (status === "succeeded") {
        const [freshOrder] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
        if (freshOrder) {
          await disableRefundedProductCards(tx, orgId, order.id, freshOrder.refundedMinor === freshOrder.capturedMinor);
          await applyPendingRestockInTx(tx, orgId, freshOrder, leg.id, now);
        }
      }
    }
  }, { orgId });
  if (status === "failed") throw new RefundError(409, `${label} declined the refund`);
  return { id, status };
}

/** Steps 2 and 3 for one leg. Asks Stripe (or finds the refund an earlier try made) and books it into the leg's pending row. */
async function settleLeg(db: Db, stripe: StripePort, order: OrderRow, leg: StripeLeg, unsent: string[], requestId: string, input: RefundInput, resumed: boolean) {
  const orgId = order.orgId;
  const [intent] = await db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.id, leg.id)));
  if (!intent) throw new RefundError(409, "Stripe rejected its share of this refund earlier. The gift card part was returned; ask for a new refund of the rest. Any earlier share of this refund stays paid back.");
  const pi = intent.providerPaymentId ?? intent.paymentIntent ?? leg.paymentIntent;
  if (!pi || pi !== leg.paymentIntent || intent.orderId !== order.id || intent.amountMinor !== leg.amountMinor || !routeMatches(order, intent)) {
    throw new RefundError(409, "The reserved refund does not match its payment.");
  }
  const refundId = intent.providerRefundId ?? intent.stripeRefundId;
  let refund: { id: string; status: string | null; amount: number } | undefined = refundId
    ? { id: refundId, status: intent.status === "succeeded" ? "succeeded" : intent.status === "failed" ? "failed" : "pending", amount: Number(intent.amountMinor) }
    : undefined;
  const unknown = (what: string) => new RefundError(502, `Stripe did not confirm ${what}. The request stays open: send it again with the same Idempotency-Key and Stripe will not refund twice.`, true);
  if (!refund && resumed) {
    // Only Stripe's list can say an earlier try made no refund: its idempotency key is kept for 24 hours, and this run may come later.
    try { refund = await findRefund(stripe, pi, leg.id); } catch (error) {
      logger.warn("refund.stripe_list_failed", { orgId, orderId: order.id, requestId, reason: (error as Error).message });
      throw unknown("whether an earlier try made the refund");
    }
  }
  const notifyMeta: Record<string, string> = input.notify === false ? { notify: "false" } : {};
  if (!refund) {
    const note = effectiveNoteOf(input);
    try {
      refund = await stripe.createRefund({
        payment_intent: pi,
        amount: Number(leg.amountMinor),
        metadata: {
          org_id: orgId, order_id: order.id, governance_request_id: leg.id,
          ...(note ? { note } : {}),
          ...notifyMeta,
        },
      }, leg.id, STRIPE_CLIENT_CALL);
    } catch (error) {
      if (!refusedByStripe(error)) {
        logger.warn("refund.stripe_unknown", { orgId, orderId: order.id, requestId, reason: (error as Error).message });
        throw unknown("the refund");
      }
      logger.warn("refund.stripe_rejected", { orgId, orderId: order.id, requestId, reason: (error as Error).message });
      // The request ends here, so every leg it has not sent goes with this one: a pending row with no Stripe id would hold room on its payment for good.
      // Under the order's lock, as every path that spends the order's money.
      await withTx(db, async (tx) => {
        await tx.select({ id: orders.id }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).for("update");
        await tx.delete(refundLines).where(and(eq(refundLines.orgId, orgId), inArray(refundLines.refundId, unsent)));
        await tx.delete(refunds).where(and(eq(refunds.orgId, orgId), inArray(refunds.id, unsent), isNull(refunds.providerRefundId), isNull(refunds.stripeRefundId)));
      });
      throw new RefundError(409, `Stripe rejected its share (${leg.amountMinor} minor units) of the refund. The gift card part was already returned; ask for a new refund of the rest. Any earlier share of this refund stays paid back.`);
    }
  }
  try {
    await withTx(db, (tx) => applyRefundUpdate(tx, { orgId, eventId: leg.id, now: new Date() }, {
      ...refund!, payment_intent: pi, currency: order.currency, metadata: { governance_request_id: leg.id, ...notifyMeta },
    }, true));
  } catch (error) {
    logger.error("refund.stripe_booking_failed", error, { orgId, orderId: order.id, requestId, refundId: refund.id });
    throw unknown(`booking of refund ${refund.id}`);
  }
  const [booked] = await db.select({ status: refunds.status }).from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.id, leg.id)));
  if (booked?.status === "failed") throw new RefundError(409, `Stripe declined its share of the refund (${refund.id}). The gift card part was already returned; ask for a new refund of the rest. Any earlier share of this refund stays paid back.`);
  return { id: refund.id, status: booked?.status ?? refund.status };
}

/** Step 4. Stores the answer, and gives a replacement gift card this request made its code, the first time a run gets here. */
async function finishPlan(db: Db, orgId: string, requestId: string, answer: Record<string, unknown>): Promise<{ body: Record<string, unknown>; once?: Record<string, unknown> }> {
  return withTx(db, async (tx) => {
    // The payment has been booked. Capture the order under the same lock as the
    // history cutoff so a resumed transfer cannot pick up a later refund.
    const processed = answer.processedReturn as ProcessReceipt | undefined;
    if (processed && !processed.money) {
      const order = await lockOrder(tx, orgId, (answer.order as { id: string }).id);
      await stampReturnReceipt(tx, orgId, requestId);
      answer = { ...answer, processedReturn: { ...processed, money: moneySnapshot(order) } };
    }
    const [row] = await tx.select({ cardId: refundPlans.replacementGiftCardId, shown: refundPlans.codeShown }).from(refundPlans)
      .where(and(eq(refundPlans.orgId, orgId), eq(refundPlans.requestId, requestId))).for("update");
    if (!row?.cardId || row.shown) {
      await tx.update(refundPlans).set({ result: answer }).where(and(eq(refundPlans.orgId, orgId), eq(refundPlans.requestId, requestId)));
      return { body: answer };
    }
    const { card, code } = await rekeyGiftCard(tx, orgId, row.cardId);
    const body = { ...answer, allocation: (answer.allocation as Allocation[]).map((a) => "giftCardId" in a && a.giftCardId === card.id ? { ...a, lastCharacters: card.lastCharacters } : a) };
    await tx.update(refundPlans).set({ result: body, codeShown: true }).where(and(eq(refundPlans.orgId, orgId), eq(refundPlans.requestId, requestId)));
    return { body, once: { giftCardCode: code } };
  });
}

/** Queues refunds/create for what the request has made, once Stripe has accepted (or refused) every leg it was asked for. */
const queueCreated = (db: Db, order: OrderRow, requestId: string, input: RefundInput) =>
  withTx(db, async (tx) => {
    const [freshOrder] = await tx.select().from(orders).where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id)));
    await queueRequestRefundCreated(tx, freshOrder ?? order, requestId, input.notify);
  });

const queueReturnedLegsCreated = (db: Db, order: OrderRow, requestId: string, plan: Plan, input: RefundInput) =>
  withTx(db, async (tx) => {
    const [freshOrder] = await tx.select().from(orders).where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id)));
    const current = freshOrder ?? order;
    const legIds = ((plan.result as { allocation?: { refundId?: string }[] }).allocation ?? []).flatMap((a) => (a.refundId ? [a.refundId] : []));
    const nonGatewayTxs = tx.select({ id: paymentTransactions.id }).from(paymentTransactions).where(and(
      eq(paymentTransactions.orgId, current.orgId), eq(paymentTransactions.orderId, current.id),
      eq(paymentTransactions.providerEventId, requestId),
      inArray(paymentTransactions.provider, ["gift_card", "store_credit"]),
      eq(paymentTransactions.kind, "refund"),
    ));
    const rows = await tx.select().from(refunds).where(and(
      eq(refunds.orgId, current.orgId), eq(refunds.orderId, current.id), ne(refunds.status, "failed"),
      or(inArray(refunds.id, [requestId, ...legIds]), inArray(refunds.giftTransactionId, nonGatewayTxs)),
    )).orderBy(asc(refunds.createdAt), asc(refunds.id));
    if (rows.length) await queueRefundCreated(tx, current, { id: requestId, rows, notify: input.notify });
  });

/** `mayReadPersonalData`: the requester's right, which decides whether a refund that would make a replacement gift card may run; `onGraphql`: the request came by Admin GraphQL, which cannot show the card's code, so none may (see `refuseReplacementCard`). */
export async function refundOrder(db: Db, stripe: StripePort | undefined, orgId: string, requestId: string, input: RefundRequestInput, mayReadPersonalData: boolean, onGraphql = false, tax: TaxClient | undefined = stripe, registry?: CheckoutDeps["registry"]): Promise<ExecResult> {
  const { plan, resumed, gateway } = await commitPlan(db, orgId, requestId, input, mayReadPersonalData, onGraphql, stripe, registry);
  const body = plan.result as {
    refund: { id: string; status: string | null; amountMinor: number; currency: string; legs?: RefundLegSummary[]; refundIds?: string[] };
    legs?: RefundLegSummary[];
    refundIds?: string[];
    order: { id: string; number: number };
  };
  const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, body.order.id)));
  const route = gateway ? null : await assertStripeRoute(db, orgId, order);
  if (route && stripe?.forRoute) {
    const original = stripe.forRoute(route);
    const prior = tax;
    tax = prior && "taxFor" in prior ? { ...prior, taxFor: id => id === "stripe_tax" ? original : prior.taxFor?.(id) } : original;
    stripe = original;
  }
  let answer = plan.result;
  if (plan.stripeMinor > 0n) {
    try {
      const settled: { id: string; status: string | null }[] = [];
      const legs = legsOf(plan, requestId, order);
      for (const [i, leg] of legs.entries()) settled.push(gateway ? await settleGatewayLeg(db, gateway, order, leg, resumed)
        : await settleLeg(db, stripe!, order, leg, legs.slice(i).map((l) => l.id), requestId, input, resumed));
      await queueCreated(db, order, requestId, input);
      const providerName = order.paymentProvider ?? "stripe";
      const priorLegs = Array.isArray(body.legs)
        ? body.legs
        : Array.isArray(body.refund.legs)
          ? body.refund.legs
          : [];
      const nonProviderLegs = priorLegs.filter((leg) => !PAYMENT_TENDERS.has(leg.provider));
      const settledProviderLegs: RefundLegSummary[] = settled.map((resultLeg, idx) => ({
        refundId: resultLeg.id,
        provider: providerName,
        status: resultLeg.status ?? "pending",
        amountMinor: String(legs[idx].amountMinor),
      }));
      const allLegs: RefundLegSummary[] = [...nonProviderLegs, ...settledProviderLegs];
      const allRefundIds = allLegs.map((leg) => leg.refundId);
      const aggregateStatus = aggregateRefundLegStatus(allLegs, settled);
      answer = {
        ...plan.result,
        refundIds: allRefundIds,
        legs: allLegs,
        refund: {
          ...body.refund,
          id: settled[0].id,
          status: aggregateStatus,
          refundIds: allRefundIds,
          legs: allLegs,
        },
      };
    } catch (error) {
      // A refusal ends the request, and the gift card part stays paid back: a replacement card it made must reach the caller now or never.
      if (error instanceof RefundError && !error.outcomeUnknown) {
        if (gateway) await queueReturnedLegsCreated(db, order, requestId, plan, input);
        else await queueCreated(db, order, requestId, input);
        const { once } = await finishPlan(db, orgId, requestId, plan.result);
        if (input.processing) {
          throw new RefundError(409, "The goods were already processed. The payment provider declined a refund. Check the return balance and refund only the unpaid amount without processing the items again.");
        }
        if (once) error.once = once;
      }
      throw error;
    }
  }
  if (tax) await reverseAfterRefund(db, tax, orgId, order.id);
  const done = await finishPlan(db, orgId, requestId, answer);
  return { status: 201, body: done.body, ...(done.once ? { once: done.once } : {}) };
}
