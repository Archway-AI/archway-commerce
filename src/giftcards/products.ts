// Gift cards sold as products (GIFT-11). When an order is paid, each unit of a line whose product is a gift card gets a card worth the line's unit price,
// in the order's currency. Shopify does the same and sends the code to the buyer; refunding the line deactivates a card that has not been spent.
//
// Both steps are safe to run twice: the row of (order line, unit) is the guard for issuing, and a card that is already disabled is left alone.
import { createHash, randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { prepared } from "../db/prepared.ts";
import { giftCards, orderGiftCards, orders, refunds } from "../db/schema.ts";
import { assessOrder } from "../orders/risk.ts";
import { editFlag, segmentText, withSegment } from "../orders/attention.ts";
import { decimal } from "../format.ts";
import { disableGiftCard, issueGiftCard, queueGiftCardEvent } from "./store.ts";

/** A UUID derived from the order line and unit, so the card's governance-request reference is the same on every run. */
const issueRef = (orderLineId: string, unit: number): string => {
  const h = createHash("sha256").update(`gift-card-product:${orderLineId}:${unit}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/**
 * Settles the cards the order's hold voided, as a person releases the hold (src/orders/holds.ts), under the order's lock and before the missing
 * cards are issued. With no refund on the order that has not failed, each works again as it was: the same code and balance. With one (pending or
 * succeeded, with lines or without, of any tender), every one stays disabled for good: it no longer names the order (`voidedForOrder`), so nothing
 * after the release, a refund that fails included, can enable it. The order's money is then for a person to settle: staff replace or refund
 * what is still owed, which the order's attention flag tells them, a segment per card (keptDisabledText). A card staff disabled has no
 * `voidedForOrder` and is never touched. A cancelled order restores nothing either, whatever its refunds: a cancel is final for its cards (a
 * release of the hold it kept is no reason to bring one back), so any card still naming it is retired with its segment.
 */
export async function settleVoidedCardsOnRelease(tx: Tx, order: Pick<typeof orders.$inferSelect, "orgId" | "id" | "number" | "currency" | "status">): Promise<void> {
  const cancelled = order.status === "cancelled";
  const [refund] = cancelled ? [] : await tx.select({ id: refunds.id }).from(refunds).where(and(eq(refunds.orgId, order.orgId), eq(refunds.orderId, order.id), ne(refunds.status, "failed"))).limit(1);
  if (!cancelled && !refund) {
    const restored: (typeof giftCards.$inferSelect)[] = [];
    for (const cardId of await voidedCardIds(tx, order)) {
      const card = await restoreVoidedCard(tx, order, cardId);
      if (card) restored.push(card);
    }
    await dropSuspendedSegment(tx, order, restored); // it works again: nothing for staff to do
    return;
  }
  await retireVoidedCards(tx, order, `${cancelled ? "this order was cancelled" : "this order had a refund while it was held"}, so releasing the hold did not restore it`);
}

/**
 * The segment of a card the order's live hold suspended (voidCardsForHold): it only waits for the hold, and a clean release makes it work again.
 * Staff must not take it for a card disabled for good: one they mean to replace, they disable first (src/giftcards/staff-disable.ts), which retires
 * it. It goes when the card works again or is retired by staff; a release with a refund, or a cancel, replaces it with the kept-disabled segment
 * (same prefix). Never the code.
 */
const suspendedText = (card: Pick<typeof giftCards.$inferSelect, "id" | "lastCharacters">) => segmentText(keptDisabledPrefix(card),
  `is only suspended while this order is held: releasing the hold with no refund on the order makes it work again. To replace it, first disable it `
  + `in Admin (cm.gift_card.disable), which retires it for good`);

/** Takes away the suspension segments of `cards` (they work again, or staff retired them). Under the order's lock. */
export async function dropSuspendedSegment(tx: Tx, order: Pick<typeof orders.$inferSelect, "orgId" | "id">, cards: Pick<typeof giftCards.$inferSelect, "id" | "lastCharacters">[]): Promise<void> {
  if (cards.length) await editFlag(tx, order, (flag) => cards.reduce((next, card) => withSegment(next, keptDisabledPrefix(card), null), flag), new Date());
}

/**
 * The attention segment of a card a release kept disabled for good: by its last characters for staff to read and its id to keep it apart from
 * another card of the order with the same last characters (they are random), never its code (that stays on the card's own pages). It
 * states the card's balance at the release (the row `retireVoidedCards` saved under the card's lock) and the value it was issued with, apart: the
 * card may have been spent before the hold, and the order's refund may already have paid some of it back, so what is owed is for staff to
 * reconcile, never the issued value as such. Never holds "; ".
 */
const keptDisabledPrefix = (card: Pick<typeof giftCards.$inferSelect, "id" | "lastCharacters">) => `Gift card ending ${card.lastCharacters} (card ${card.id}) `;
const keptDisabledText = (card: Pick<typeof giftCards.$inferSelect, "id" | "lastCharacters" | "initialMinor" | "balanceMinor">, currency: string, why: string) => {
  const balance = `balance ${decimal(card.balanceMinor, currency)} ${currency} of ${decimal(card.initialMinor, currency)} ${currency} issued`;
  return segmentText(keptDisabledPrefix(card), `stays disabled for good: ${why}. Now: `
    + (card.balanceMinor === 0n
      ? `${balance}: nothing is left on it, and the buyer is owed value only if staff decide so. If they do, reconcile the card's redemptions and this `
        + `order's refunds first, then issue a replacement (cm.gift_card.issue) or refund it for that amount only`
      : `${balance}. Staff must reconcile the card's redemptions and this order's refunds first, then issue a replacement `
        + `(cm.gift_card.issue) or refund it for only the amount still owed, never the issued value as such`));
};

export const CANCELLED_WHILE_HELD = "this order was cancelled while it was held, so it will not work again";
/**
 * The cards the order's hold voided stop naming it, and stay disabled for good: at a release with a refund on the order, and when the hold ends as
 * refunded or the order is cancelled. Each one's segment on the order's flag (its suspension) becomes the kept-disabled one, saying `why`, its
 * balance and what staff do. Under the order's lock. A repeat finds none.
 */
export async function retireVoidedCards(tx: Tx, order: Pick<typeof orders.$inferSelect, "orgId" | "id" | "currency">, why = CANCELLED_WHILE_HELD): Promise<(typeof giftCards.$inferSelect)[]> {
  const retired: (typeof giftCards.$inferSelect)[] = [];
  for (const cardId of await voidedCardIds(tx, order)) {
    const [card] = await tx.select().from(giftCards).where(and(eq(giftCards.orgId, order.orgId), eq(giftCards.id, cardId))).for("update");
    if (!card || card.status !== "disabled" || card.voidedForOrder !== order.id) continue;
    const [saved] = await tx.update(giftCards).set({ voidedForOrder: null, version: card.version + 1, updatedAt: sql`now()` })
      .where(and(eq(giftCards.orgId, order.orgId), eq(giftCards.id, cardId))).returning();
    retired.push(saved);
  }
  if (retired.length) await editFlag(tx, order, (flag) => retired.reduce((next, card) => withSegment(next, keptDisabledPrefix(card), keptDisabledText(card, order.currency, why)), flag), new Date());
  return retired;
}

/** The cards the order's hold voided and that still name it, found by what was recorded when each was issued (never the product's catalogue flag). */
const voidedCardIds = async (tx: Tx, order: Pick<typeof orders.$inferSelect, "orgId" | "id">): Promise<string[]> =>
  (await tx.select({ cardId: orderGiftCards.giftCardId }).from(orderGiftCards)
    .innerJoin(giftCards, and(eq(giftCards.orgId, orderGiftCards.orgId), eq(giftCards.id, orderGiftCards.giftCardId)))
    .where(and(eq(orderGiftCards.orgId, order.orgId), eq(orderGiftCards.orderId, order.id), eq(giftCards.voidedForOrder, order.id))).orderBy(asc(orderGiftCards.giftCardId))).map((r) => r.cardId);

type OrderKey = [orgId: string, orderId: string];
// Units of each line refunded by a refund that has not failed.
const refundedUnits = prepared<OrderKey, { lineId: string; quantity: number }>("gift_card_refunded_units", sql`
  select l.order_line_id as "lineId", coalesce(sum(l.quantity), 0)::int as quantity
  from base.cm__refund_lines l join base.cm__refunds r on r.org_id = l.org_id and r.id = l.refund_id
  where l.org_id = $1 and l.order_id = $2 and r.status <> 'failed' group by l.order_line_id`);
// The order's gift card lines; the price stays text (pg's bigint) until it is made a bigint below.
const giftCardLines = prepared<OrderKey, { id: string; quantity: number; editedQuantity: number | null; unitPriceMinor: string }>("gift_card_order_lines", sql`
  select l.id, l.quantity, l.edited_quantity as "editedQuantity", l.unit_price_minor as "unitPriceMinor"
  from base.cm__order_lines l join base.cm__products p on p.org_id = l.org_id and p.id = l.product_id
  where l.org_id = $1 and l.order_id = $2 and p.is_gift_card = true order by l.id asc`);
const issuedUnits = prepared<[orgId: string, orderLineId: string], { unit: number }>("gift_card_issued_units", sql`
  select unit_index as unit from base.cm__order_gift_cards where org_id = $1 and order_line_id = $2`);

type CardOrder = Pick<typeof orders.$inferSelect, "orgId" | "id" | "number" | "currency" | "financialStatus" | "status" | "holdReason" | "holdResolution">;

/**
 * Issues the cards a paid order owes for its gift card lines, in the caller's transaction. Returns how many were made now. A held order owes none
 * yet: a payment that was short, in another currency or otherwise in doubt must not put spendable money in the buyer's hands. Releasing the hold
 * (src/orders/holds.ts) calls this again, and the cards are issued then.
 */
export async function issueCardsForOrder(tx: Tx, order: CardOrder): Promise<number> {
  if (order.holdReason !== null || order.status === "cancelled" || (order.financialStatus !== "paid" && order.financialStatus !== "partially_refunded")) return 0;
  // A unit refunded before its card was issued (the order was held) is owed no card. Refunds retire the lowest units (refunded-products.ts), so
  // the units owed are the ones above the refunded quantity. A refund that has not failed counts: its money is on its way back.
  const refunded = new Map((await refundedUnits(tx, order.orgId, order.id)).map((r) => [r.lineId, r.quantity]));
  const lines = (await giftCardLines(tx, order.orgId, order.id)).map((l) => ({ ...l, unitPriceMinor: BigInt(l.unitPriceMinor) }));
  if (!lines.length) return 0;
  // The risk hold is decided before a card exists: Stripe's charge (with its Radar rating) can arrive before the payment that makes the order
  // paid, and an order that assessment holds owes no card yet. A hold a person released is not assessed again here.
  if (order.holdResolution !== "released" && (await assessOrder(tx, order.orgId, order.id, new Date())).order.holdReason !== null) return 0;
  let made = 0;
  for (const line of lines) {
    const units = line.editedQuantity ?? line.quantity;
    if (line.unitPriceMinor <= 0n) continue;
    const have = new Set((await issuedUnits(tx, order.orgId, line.id)).map((r) => r.unit));
    for (let unit = (refunded.get(line.id) ?? 0) + 1; unit <= units; unit++) {
      if (have.has(unit)) continue;
      const { card, code } = await issueGiftCard(tx, order.orgId, {
        initialMinor: Number(line.unitPriceMinor), currency: order.currency, codeSha256: null, lastCharacters: null, expiresAt: null, note: `Bought on order #${order.number}`,
      }, `order:${order.number}`, issueRef(line.id, unit));
      await tx.insert(orderGiftCards).values({ orgId: order.orgId, id: randomUUIDv7(), orderId: order.id, orderLineId: line.id, unitIndex: unit, giftCardId: card.id, code: code! });
      made++;
    }
  }
  return made;
}

/** The words a voided card's note starts with, for people. Which cards the hold voided is `voidedForOrder` (db/0762), not this text. */
const voidNote = (orderNumber: number) => `Void while order #${orderNumber} is held. `;

/**
 * A paid order that issued its cards and was held after that (Stripe's high-risk charge came after the paid session, as Stripe may send them)
 * voids them: each active card is disabled, its balance kept, and names the order in `voidedForOrder`, so no code pays until a person releases
 * the hold (settleVoidedCardsOnRelease then restores it, or keeps it disabled for good). Safe to run twice: a card already disabled is left alone. Returns how many were voided now.
 * A cancelled order, or one whose hold a person already ended, is final for its cards: its hold voids nothing and marks nothing (the
 * cards stay as the cancel left them; a card voided before the cancel was retired by it). Otherwise a charge event arriving after the cancel would
 * mark a card that a later release of the lingering hold restores, even after staff disabled and replaced it. `order` is the row the caller
 * locked (assessOrder), so a cancel cannot land between this check and the void.
 */
export async function voidCardsForHold(tx: Tx, order: Pick<typeof orders.$inferSelect, "orgId" | "id" | "number" | "holdReason" | "holdResolution" | "status">): Promise<number> {
  if (order.holdReason === null || order.holdResolution !== null || order.status === "cancelled") return 0;
  const rows = await tx.select({ cardId: orderGiftCards.giftCardId }).from(orderGiftCards)
    .where(and(eq(orderGiftCards.orgId, order.orgId), eq(orderGiftCards.orderId, order.id))).orderBy(asc(orderGiftCards.giftCardId));
  const suspended: (typeof giftCards.$inferSelect)[] = [];
  for (const { cardId } of rows) {
    const [card] = await tx.select().from(giftCards).where(and(eq(giftCards.orgId, order.orgId), eq(giftCards.id, cardId))).for("update");
    if (!card || card.status !== "active") continue;
    const [saved] = await tx.update(giftCards).set({ status: "disabled", disabledAt: sql`now()`, voidedForOrder: order.id, note: voidNote(order.number) + (card.note ?? ""), version: card.version + 1, updatedAt: sql`now()` })
      .where(and(eq(giftCards.orgId, order.orgId), eq(giftCards.id, cardId))).returning();
    await queueGiftCardEvent(tx, "gift_cards/disable", withheldNote(saved));
    suspended.push(saved);
  }
  // Staff see on the order that each card only waits for the hold (suspendedText); the card's read says it too (src/giftcards/store.ts heldForOrder).
  if (suspended.length) await editFlag(tx, order, (flag) => suspended.reduce((next, card) => withSegment(next, keptDisabledPrefix(card), suspendedText(card)), flag), new Date());
  return suspended.length;
}

/** Enables a card this order's hold voided, and only such a card: one staff disabled, or one retired, has no `voidedForOrder`. The note loses the void's words if it still has them. */
async function restoreVoidedCard(tx: Tx, order: Pick<typeof orders.$inferSelect, "orgId" | "id" | "number">, cardId: string): Promise<typeof giftCards.$inferSelect | null> {
  const [card] = await tx.select().from(giftCards).where(and(eq(giftCards.orgId, order.orgId), eq(giftCards.id, cardId))).for("update");
  if (!card || card.status !== "disabled" || card.voidedForOrder !== order.id) return null;
  const mark = voidNote(order.number);
  const note = card.note?.startsWith(mark) ? card.note.slice(mark.length) || null : card.note;
  const [saved] = await tx.update(giftCards).set({ status: "active", disabledAt: null, voidedForOrder: null, note, version: card.version + 1, updatedAt: sql`now()` })
    .where(and(eq(giftCards.orgId, order.orgId), eq(giftCards.id, cardId))).returning();
  await queueGiftCardEvent(tx, "gift_cards/update", withheldNote(saved));
  return saved;
}

/**
 * A card's note is free text about whoever it was for, and a gift card event names no customer, so erasure cannot find a copy in one. The events a
 * hold and its release queue leave it null, as a webhook hides a personal field from a subscriber that may not read one (src/governance/pii.ts).
 */
const withheldNote = (card: typeof giftCards.$inferSelect) => ({ ...card, note: null });

/**
 * A refund of gift card lines (`lineIds`) or of the whole order (`all`) disables the cards bought on them, unless a card was spent from: one with money
 * used is left for a person to decide. Returns the ids disabled.
 */
export async function disableCardsForRefund(tx: Tx, orgId: string, orderId: string, scope: { lineIds: string[] } | { all: true }): Promise<string[]> {
  const rows = await tx.select({ cardId: orderGiftCards.giftCardId }).from(orderGiftCards)
    .where(and(eq(orderGiftCards.orgId, orgId), eq(orderGiftCards.orderId, orderId), ...("all" in scope ? [] : [inArray(orderGiftCards.orderLineId, scope.lineIds.length ? scope.lineIds : [randomUUIDv7()])])));
  const disabled: string[] = [];
  for (const { cardId } of rows) {
    const [card] = await tx.select().from(giftCards).where(and(eq(giftCards.orgId, orgId), eq(giftCards.id, cardId))).for("update");
    if (!card || card.status === "disabled" || card.balanceMinor !== card.initialMinor) continue;
    await disableGiftCard(tx, orgId, cardId, card.version);
    disabled.push(cardId);
  }
  return disabled;
}
