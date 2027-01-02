// The money fence (FENCE1; Mike, 8 Dec: decisions 1 and 4). One rule, in one place, for every path that spends an order's money by unit.
//
// Item refunds and returns pay a unit's value out of what the customer paid. That sum is only proven for an order whose units were all paid in
// one sale, by one payment, and never changed. So, until the ledger tracks funded units:
//   - an order with a committed edit, an exchange, or more than one Stripe sale payment: no refund by item, no return (a refund by amount stays);
//   - an order with a live refund by item, or a return that still claims units: no edit, staged or direct;
//   - an exchange is refused everywhere.
// Callers hold the order lock and ask `fenceRefusal` with the order they locked, at request time and again at execution. A caller throws its own
// error type with the message it gets back: the rule and the words live here only.
import { and, eq, sql } from "drizzle-orm";
import { claimedReturnLine, claimsReturnedUnits } from "../returns/claims.ts";
import type { Queryable } from "../db/client.ts";
import { providerOperations, orderEdits, returnExchangeLines, returnLines, returns } from "../db/schema.ts";
import { editPayments } from "./payment-intents.ts";
import type { OrderRow } from "./common.ts";
import { failedSplitRefundLines, liveDirectRefundLines } from "./return-refund-balance.ts";

/** What a caller is about to do. A refund by amount is not in this list: it is allowed on every order. */
export type FenceAct = "refund_items" | "return" | "edit" | "exchange";

/** What an order has, as far as the fence cares. */
export type FenceFacts = { ddp?: boolean; edited: boolean; exchanged: boolean; stripeSales: number; liveItemRefund: boolean; liveReturn: boolean };

export const FENCE_MESSAGES = {
  unitsFenced: "Item refunds and returns are not available on edited or exchanged orders yet. Refund an amount instead.",
  editFenced: "This order cannot be edited while an item refund or a return is open on it. Orders with an item refund or a return are not editable yet.",
  exchangeFenced: "Exchanges are not available yet. Return the items and place a new order.",
} as const;

/** The rule, as a table of what each act needs to be false. Pure: the tests read it, the loader feeds it. */
export function fenceRule(act: FenceAct, f: FenceFacts): string | null {
  switch (act) {
    case "refund_items":
    case "return":
      return f.edited || f.exchanged || f.stripeSales > 1 ? FENCE_MESSAGES.unitsFenced : null;
    case "edit":
      if (f.ddp) return "Lines and shipping on a DDP order cannot change without recalculating landed cost.";
      return f.liveItemRefund || f.liveReturn ? FENCE_MESSAGES.editFenced : null;
    case "exchange":
      return FENCE_MESSAGES.exchangeFenced;
  }
}

/** Reads the order's facts. Under the order lock the answer cannot change before the caller acts. */
export async function fenceFacts(q: Queryable, order: Pick<OrderRow, "orgId" | "id" | "stripePaymentIntentId" | "landedCostMode">): Promise<FenceFacts> {
  const [edit] = await q.select({ one: sql<number>`1` }).from(orderEdits).where(and(eq(orderEdits.orgId, order.orgId), eq(orderEdits.orderId, order.id))).limit(1);
  const [exchange] = await q.select({ one: sql<number>`1` }).from(returnExchangeLines)
    .innerJoin(returns, and(eq(returns.orgId, returnExchangeLines.orgId), eq(returns.id, returnExchangeLines.returnId)))
    .where(and(eq(returnExchangeLines.orgId, order.orgId), eq(returnExchangeLines.orderId, order.id), claimsReturnedUnits)).limit(1);
  const [live] = await q.select({ one: sql<number>`1` }).from(returnLines)
    .innerJoin(returns, and(eq(returns.orgId, returnLines.orgId), eq(returns.id, returnLines.returnId)))
    .where(and(eq(returnLines.orgId, order.orgId), eq(returnLines.orderId, order.id), claimedReturnLine)).limit(1);
  const payments = await editPayments(q, order);
  const itemRefunds = (await liveDirectRefundLines(q, order.orgId, order.id)).length + (await failedSplitRefundLines(q, order.orgId, order.id)).length;
  return {
    ...(order.landedCostMode === "ddp" ? { ddp: true } : {}),
    edited: Boolean(edit), exchanged: Boolean(exchange), stripeSales: payments.length + (order.stripePaymentIntentId ? 1 : 0),
    liveItemRefund: itemRefunds > 0, liveReturn: Boolean(live || exchange),
  };
}

/** The refusal for `act` on this order, or null when it may go on. The one call every fenced path makes. */
export async function fenceRefusal(q: Queryable, order: Pick<OrderRow, "orgId" | "id" | "stripePaymentIntentId" | "landedCostMode">, act: FenceAct): Promise<string | null> {
  if (act === "edit") {
    const [active] = await q.select({ key: providerOperations.operationKey }).from(providerOperations)
      .where(and(eq(providerOperations.orgId, order.orgId), sql`${providerOperations.operationKey} like ${"order:" + order.id + ":%"}`,
        sql`${providerOperations.state} in ('sent','unknown')`)).limit(1);
    if (active) return "An authorization operation is pending";
  }
  if (act === "exchange") return fenceRule(act, { edited: false, exchanged: false, stripeSales: 0, liveItemRefund: false, liveReturn: false });
  return fenceRule(act, await fenceFacts(q, order));
}

/** What the admin shows: the refusal, if any, for item refunds and returns and for edits, from the same rule (the engine stays the authority). */
export async function fenceView(q: Queryable, order: Pick<OrderRow, "orgId" | "id" | "stripePaymentIntentId" | "landedCostMode">): Promise<{ unitRefunds: string | null; edits: string | null }> {
  const facts = await fenceFacts(q, order);
  return { unitRefunds: fenceRule("refund_items", facts), edits: fenceRule("edit", facts) };
}

/**
 * Every governed action that moves money, and how the fence meets it. A new money action must be added here (src/orders/fence.test.ts fails until it is):
 * `fenced` names the file whose code calls `fenceRefusal` for it; `exempt` says in a sentence why no refund by unit, return, edit or exchange can happen through it.
 */
export const MONEY_ACTION_FENCE: Record<string, { fenced: string } | { exempt: string }> = {
  "cm.orders.capture": { exempt: "settles the authorized balance without editing the order or returning funds" },
  "cm.orders.void": { exempt: "releases an uncaptured authorization without a refund" },
  "cm.payment.refund": { fenced: "src/orders/refund.ts" },
  "cm.payment.reconciliation_resolve": { exempt: "resolves a stuck or ambiguous provider operation by confirming, binding, or reversing the original payment amount; it never edits an order or refunds by item" },
  "cm.order_edit.commit": { fenced: "src/orders/edit-session.ts" },
  "cm.return.settle_exchange": { fenced: "src/returns/exchange.ts" },
  "cm.order.mark_as_paid": { exempt: "collects the balance of an unpaid order; pays nothing out and edits nothing" },
  "cm.order.collect_balance": { exempt: "collects a pre-order's scheduled balance; pays nothing out and edits nothing (its second sale fences item refunds)" },
  "cm.order_edit.send_payment_link": { exempt: "collects what a committed edit owes; the edit was fenced when it was committed" },
  "cm.order_edit.mark_paid": { exempt: "records what a committed edit owes as paid; the edit was fenced when it was committed" },
  "cm.draft_order.complete": { exempt: "creates a new order from a draft; it has no edit, refund or return yet" },
  "cm.subscription.billing_attempt_create": { exempt: "pays a subscription's open renewal invoice, whose order the renewal path then makes new; it pays nothing out of an order and edits none" },
  "cm.gift_card.issue": { exempt: "creates stored value; moves nothing out of an order" },
  "cm.gift_card.import": { exempt: "creates stored value from a file; moves nothing out of an order" },
  "cm.customer.store_credit_credit": { exempt: "adds to a customer's store-credit balance (from m1/v1); it names no order, line or return, so it cannot refund by unit, return, edit or exchange" },
  "cm.customer.store_credit_debit": { exempt: "takes from a customer's store-credit balance (from m1/v1); it names no order, line or return, so it cannot refund by unit, return, edit or exchange" },
  "cm.shipping_label.record_adjustment": { exempt: "records a carrier postage or reweigh adjustment on a shipping label ledger without touching customer order payments, items, edits or returns" },
};
