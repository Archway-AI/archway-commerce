// What each staged order edit action, the balance actions and the risk assessment do when governance lets them run (spread into orderExecutors).
// Stripe is asked only after the transaction that committed an edit: the commit never waits on, or rolls back with, an outside call. A payment link
// that cannot be made leaves the edit committed and says so in the answer; `cm.order_edit.send_payment_link` makes it later.
import { and, eq, inArray, sql } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import type { Db } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { orderEdits, orderLines, orders, shops } from "../db/schema.ts";
import type { Params } from "../governance/port.ts";
import type { ExecResult, Executors } from "../governance/run.ts";
import { STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { logger } from "../ops/log.ts";
import { exchangeBudgets } from "../returns/exchange-budget.ts";
import { PAYMENTS_SHOP_CODE, paymentsShopMessage, requirePaymentsShop } from "../ops/payments-shop.ts";
import { createBalanceLink, markEditPaid } from "./edit-balance.ts";
import { settleEditTaxQuietly } from "./edit-tax.ts";
import type { EditPayment } from "./edit-balance.ts";
import {
  addCustomInput, addCustomItem, addShippingLine, addShippingLineInput, approvedTerms, addDiscountInput, addLineDiscount, addVariant, addVariantInput, balanceOf, beginInput, beginSession, commitInput, commitSession, discardSession, getSession, removeDiscount, removeShippingLine,
  quoteSession, sessionView, setQuantity, setQuantityInput, updateDiscount, updateDiscountInput, updateShippingLine, updateShippingLineInput,
} from "./edit-session.ts";
import { refundLegs, totalRoom } from "./payment-intents.ts";
import { returnRefundClaims } from "./return-refund-balance.ts";
import { assessOrder, assessmentView } from "./risk.ts";
import { findOrder, queueEvent } from "./common.ts";
import { editView, orderBrief } from "./views.ts";

const text = (p: Params, name: string) => p[name] as string;
/** What the approver was shown as owed (the planner puts it in the request, and governance measures it). */
const owedMinor = (p: Params): bigint => {
  if (typeof p.owedMinor !== "number" || !Number.isSafeInteger(p.owedMinor)) throw new WriteError(409, "this request carries no approved amount: ask again");
  return BigInt(p.owedMinor);
};
const ok = (status: 200 | 201, body: unknown): ExecResult => ({ status, body });

/**
 * What of a refundable balance the order's refund can return through Stripe: what the payments that hold the money can still give back, which is the order's own
 * payment and every payment an edit collected by payment link, each less its refunds. What is more was paid another way (by hand) and is returned that way.
 */
async function refundOffer(db: Db, order: { id: string; orgId: string; stripePaymentIntentId: string | null; stripeAmountTotalMinor: bigint | null }, balance: bigint, heldByExchange = 0n) {
  const room = totalRoom(await refundLegs(db, order));
  const offerable = balance > heldByExchange ? balance - heldByExchange : 0n;
  const amount = offerable < room ? offerable : room;
  return {
    amountMinor: amount.toString(), unrefundableMinor: (offerable - amount).toString(), ...(heldByExchange > 0n ? { heldByExchangeMinor: heldByExchange.toString() } : {}),
    path: `/orders/${order.id}/refunds`,
  };
}

/**
 * What of the value an edit took off the order is money the shop does not hold. An exchange's new item is paid for by the balance the
 * customer paid and by the original item's value once it is back (returns/exchange-budget.ts). Taking that item off the order gives back at most what the
 * exchange still holds: while the original has not come back the customer has it, and its value stays. The edit is not refused (it is the way out when the
 * original is back and the customer cancels); only the offer is held back.
 */
async function heldByExchange(db: Db, order: { id: string; orgId: string }, calc: { lines: { orderLineId: string | null; totalMinor: bigint; fromTotalMinor: bigint }[] }) {
  const removed = calc.lines.flatMap((l) => (l.orderLineId && l.fromTotalMinor > l.totalMinor ? [{ id: l.orderLineId, value: l.fromTotalMinor - l.totalMinor }] : []));
  if (!removed.length) return 0n;
  const lines = await db.select({ id: orderLines.id, source: orderLines.addedByReturnId }).from(orderLines)
    .where(and(eq(orderLines.orgId, order.orgId), eq(orderLines.orderId, order.id), inArray(orderLines.id, removed.map((r) => r.id))));
  const sourceOf = new Map(lines.map((l) => [l.id, l.source]));
  const takenFrom = new Map<string, bigint>();
  for (const r of removed) {
    const source = sourceOf.get(r.id);
    if (source) takenFrom.set(source, (takenFrom.get(source) ?? 0n) + r.value);
  }
  if (!takenFrom.size) return 0n;
  // `left` already counts this edit's removal as taken; what the exchange held before it is that plus the removal.
  const { left } = await exchangeBudgets(db, order.orgId, order.id, await returnRefundClaims(db, order.orgId, order.id));
  let held = 0n;
  for (const [source, value] of takenFrom) {
    const before = (left.get(source) ?? 0n) + value;
    const has = before > 0n ? before : 0n;
    if (value > has) held += value - has;
  }
  return held;
}

/** A payment link is made in the deployment's Stripe account, so only for the shop that account serves (the guard a refund has). */
const requireLinkShop = (paymentsShop: string | undefined, orgId: string) =>
  requirePaymentsShop(paymentsShop, orgId, () => new WriteError(409, paymentsShopMessage, [{ field: [], message: paymentsShopMessage, code: PAYMENTS_SHOP_CODE }]));

export function editExecutors(deps: { stripe?: StripePort; pay: EditPayment; paymentsShop?: string }, after: (db: Db) => void): Executors {
  const view = async (db: Db, orgId: string, id: string) => {
    const { order, session } = await getSession(db, orgId, id);
    return { calculatedOrder: await sessionView(db, order, session) };
  };
  /** After a staged change has committed: the tax of the staged lines is asked of Stripe (never inside the change's transaction) and kept on the session. */
  const requoted = async (db: Db, orgId: string, id: string) => {
    await quoteSession(db, deps.stripe, orgId, id, new Date());
    return view(db, orgId, id);
  };
  return {
    "cm.order_edit.begin": async ({ db, orgId }, p) => {
      const done = await withTx(db, (tx) => beginSession(tx, orgId, text(p, "idOrNumber"), beginInput(p.body).by, new Date()));
      return ok(201, await view(db, orgId, done.session.id));
    },
    "cm.order_edit.add_variant": async ({ db, orgId }, p) => {
      const done = await withTx(db, (tx) => addVariant(tx, orgId, text(p, "id"), addVariantInput(p.body), new Date()));
      return ok(201, { ...(await requoted(db, orgId, done.session.id)), addedLineId: done.lineId });
    },
    "cm.order_edit.add_custom_item": async ({ db, orgId }, p) => {
      const done = await withTx(db, (tx) => addCustomItem(tx, orgId, text(p, "id"), addCustomInput(p.body), new Date()));
      return ok(201, { ...(await requoted(db, orgId, done.session.id)), addedLineId: done.lineId });
    },
    "cm.order_edit.set_quantity": async ({ db, orgId }, p) => {
      const done = await withTx(db, (tx) => setQuantity(tx, orgId, text(p, "id"), text(p, "lineId"), setQuantityInput(p.body), new Date()));
      return ok(200, await requoted(db, orgId, done.session.id));
    },
    "cm.order_edit.add_discount": async ({ db, orgId }, p) => {
      const done = await withTx(db, (tx) => addLineDiscount(tx, orgId, text(p, "id"), text(p, "lineId"), addDiscountInput(p.body), new Date()));
      return ok(201, { ...(await requoted(db, orgId, done.session.id)), addedDiscountId: done.discountId });
    },
    "cm.order_edit.update_discount": async ({ db, orgId }, p) => {
      const done = await withTx(db, (tx) => updateDiscount(tx, orgId, text(p, "id"), text(p, "discountId"), updateDiscountInput(p.body), new Date()));
      return ok(200, { ...(await requoted(db, orgId, done.session.id)), updatedDiscountId: done.discountId });
    },
    "cm.order_edit.remove_discount": async ({ db, orgId }, p) => {
      const done = await withTx(db, (tx) => removeDiscount(tx, orgId, text(p, "id"), text(p, "discountId"), new Date()));
      return ok(200, await requoted(db, orgId, done.session.id));
    },
    "cm.order_edit.add_shipping_line": async ({ db, orgId }, p) => {
      const done = await withTx(db, (tx) => addShippingLine(tx, orgId, text(p, "id"), addShippingLineInput(p.body), new Date()));
      return ok(201, { ...(await requoted(db, orgId, done.session.id)), addedShippingLineId: done.shippingLineId });
    },
    "cm.order_edit.update_shipping_line": async ({ db, orgId }, p) => {
      const done = await withTx(db, (tx) => updateShippingLine(tx, orgId, text(p, "id"), text(p, "shippingLineId"), updateShippingLineInput(p.body), new Date(), p.addedOnly === true));
      return ok(200, await requoted(db, orgId, done.session.id));
    },
    "cm.order_edit.remove_shipping_line": async ({ db, orgId }, p) => {
      const done = await withTx(db, (tx) => removeShippingLine(tx, orgId, text(p, "id"), text(p, "shippingLineId"), new Date()));
      return ok(200, await requoted(db, orgId, done.session.id));
    },
    /** Asks Stripe Tax for the order's tax again, for the edit as it stands now: the way out of a tax that is pending. Changes nothing else. */
    "cm.order_edit.recalculate_tax": async ({ db, orgId }, p) => {
      const { session } = await getSession(db, orgId, text(p, "id"));
      if (session.status !== "open") throw new WriteError(409, `this edit was already ${session.status}`);
      return ok(200, await requoted(db, orgId, session.id));
    },
    "cm.order_edit.discard": async ({ db, orgId }, p) => {
      const done = await withTx(db, (tx) => discardSession(tx, orgId, text(p, "id"), new Date()));
      return ok(200, await view(db, orgId, done.session.id));
    },

    "cm.order_edit.commit": async ({ db, orgId, requestId, startedAt }, p) => {
      const input = commitInput(p.body);
      // Before anything is committed: an edit that asked for a link this deployment cannot make for this shop is refused whole.
      if (input.collectBalance === "payment_link") requireLinkShop(deps.paymentsShop, orgId);
      const done = await withTx(db, (tx) => commitSession(tx, orgId, text(p, "id"), input, new Date(), approvedTerms(p.approved)));
      after(db);
      await settleEditTaxQuietly(db, deps.stripe, orgId, done.edit.id);
      const balance = balanceOf(done.calc.balanceMinor);
      let edit = done.edit;
      let paymentUrl: string | null = null;
      let paymentLinkError: string | null = null;
      if (input.collectBalance === "payment_link" && done.calc.balanceMinor > 0n) {
        try {
          // The commit has committed, so it cannot be tried again: a link Stripe could not confirm is looked for now rather than left live and unrecorded.
          const link = await createBalanceLink(db, deps.stripe, deps.pay, orgId, requestId, done.edit.id, new Date(), done.calc.balanceMinor, { since: startedAt, adoptAfterUnknown: true });
          edit = link.edit; paymentUrl = link.paymentUrl;
        } catch (error) {
          paymentLinkError = error instanceof Error ? error.message : String(error);
          logger.warn("order_edit.payment_link_not_made", { orgId, editId: done.edit.id, reason: paymentLinkError });
        }
      }
      return ok(201, {
        orderEdit: editView(edit), order: orderBrief(done.order), balance,
        totals: { totalMinor: done.calc.totalMinor.toString(), differenceMinor: done.calc.differenceMinor.toString() },
        paymentUrl, ...(paymentLinkError ? { paymentLinkError } : {}),
        // A decrease is refunded through the order's refund (cm.payment.refund): the amount is offered, nothing is sent back here. The refund goes back to
        // the payments that hold the money (each payment intent, newest first); money taken by hand is not Stripe's to return (`unrefundableMinor`).
        ...(balance.kind === "refundable" ? { refundOffer: await refundOffer(db, done.order, BigInt(balance.amountMinor), await heldByExchange(db, done.order, done.calc)) } : {}),
      });
    },

    "cm.order_edit.send_payment_link": async ({ db, orgId, requestId, resumed, startedAt }, p) => {
      requireLinkShop(deps.paymentsShop, orgId);
      const link = await createBalanceLink(db, deps.stripe, deps.pay, orgId, requestId, text(p, "id"), new Date(), owedMinor(p), { resumed, since: startedAt, sendInvoice: true });
      return ok(201, { orderEdit: editView(link.edit), order: orderBrief(link.order), owedMinor: link.owedMinor.toString(), paymentUrl: link.paymentUrl });
    },

    "cm.order_edit.mark_paid": async ({ db, orgId }, p) => {
      const by = typeof (p.body as { by?: unknown } | undefined)?.by === "string" ? (p.body as { by: string }).by : "staff";
      const done = await withTx(db, (tx) => markEditPaid(tx, orgId, text(p, "id"), by, new Date(), owedMinor(p)));
      after(db);
      await settleEditTaxQuietly(db, deps.stripe, orgId, text(p, "id"));
      if (deps.stripe) {
        const stripe = deps.stripe;
        await Promise.all(done.retiredLinks.map((link) => stripe.expireSession(link, STRIPE_CLIENT_CALL).catch((e) => {
          logger.warn("order_edit.settled_link_not_expired", { orgId, editId: text(p, "id"), reason: e instanceof Error ? e.message : String(e) });
        })));
      }
      const [edit] = await db.select().from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.id, text(p, "id"))));
      return ok(200, { orderEdit: editView(edit), order: orderBrief(done.order), paidMinor: done.paidMinor.toString() });
    },

    "cm.shop.set_risk_policy": async ({ db, orgId }, p) => {
      const hold = (p.body as { holdHighRiskOrders?: unknown } | undefined)?.holdHighRiskOrders;
      if (typeof hold !== "boolean") throw new WriteError(400, "holdHighRiskOrders must be true or false");
      const previous = await withTx(db, async (tx) => {
        const [shop] = await tx.select({ hold: shops.holdHighRiskOrders }).from(shops).where(eq(shops.orgId, orgId)).for("update");
        await tx.update(shops).set({ holdHighRiskOrders: hold, version: sql`${shops.version} + 1` }).where(eq(shops.orgId, orgId));
        if (shop.hold !== hold) await queueEvent(tx, orgId, "shop/update", { holdHighRiskOrders: hold, previousHoldHighRiskOrders: shop.hold });
        return shop.hold;
      });
      after(db);
      return ok(200, { holdHighRiskOrders: hold, previousHoldHighRiskOrders: previous });
    },

    "cm.order.assess_risk": async ({ db, orgId }, p) => {
      const order = await findOrder(db, orgId, text(p, "idOrNumber"));
      const done = await withTx(db, (tx) => assessOrder(tx, orgId, order.id, new Date()));
      after(db);
      const [fresh] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
      return ok(200, { riskAssessment: assessmentView(done.assessment), changed: done.changed, held: done.held, order: orderBrief(fresh) });
    },
  };
}
