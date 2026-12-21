// Staff's disable of a gift card (cm.gift_card.disable, POST gift-cards/:id/disable): for good, as Shopify's giftCardDeactivate.
//
// A card a live hold suspended (src/giftcards/products.ts voidCardsForHold: disabled, `voidedForOrder` naming the held order) is not yet disabled
// for good: releasing the hold with no refund on the order enables it again. Staff who replace such a card must be able to make that final first,
// or the release brings the original back beside the replacement. So a disable of a suspended card answers 200 and retires it:
// it stops naming the order, keeps its balance and history, and never works again. Any other card goes through disableGiftCard (a
// card that is disabled and names no order answers 409).
import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { giftCards, orders } from "../db/schema.ts";
import { lockCartOf } from "../checkout/orders.ts";
import { dropSuspendedSegment } from "./products.ts";
import { UserError } from "../admin/input.ts";
import { disableGiftCard, lockCard, presentGiftCard, queueGiftCardEvent } from "./store.ts";

export async function staffDisableGiftCard(tx: Tx, orgId: string, id: string, expected: number) {
  const [peek] = await tx.select({ status: giftCards.status, orderId: giftCards.voidedForOrder }).from(giftCards).where(and(eq(giftCards.orgId, orgId), eq(giftCards.id, id)));
  const [held] = peek?.status === "disabled" && peek.orderId
    ? await tx.select({ id: orders.id, checkoutId: orders.checkoutId }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, peek.orderId)))
    : [];
  if (!held) return disableGiftCard(tx, orgId, id, expected);
  // The lock order of the release that would restore it (src/orders/holds.ts resolveHold): the cart, then the order, then the card. Whichever of the
  // two goes first, the other sees what it did: a card the release restored is active (and this request's version is stale), a card retired here
  // no longer names the order.
  if (held.checkoutId) await lockCartOf(tx, orgId, held.checkoutId);
  const [order] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, held.id))).for("update");
  const card = await lockCard(tx, orgId, id);
  if (card.version !== expected) throw new UserError(409, `This gift card changed (it is at version ${card.version}, you sent ${expected}). Read it again.`);
  if (card.status !== "disabled" || card.voidedForOrder !== order.id) return disableGiftCard(tx, orgId, id, expected);
  const [saved] = await tx.update(giftCards).set({ voidedForOrder: null, disabledAt: sql`now()`, version: card.version + 1, updatedAt: sql`now()` })
    .where(and(eq(giftCards.orgId, orgId), eq(giftCards.id, id))).returning();
  await queueGiftCardEvent(tx, "gift_cards/disable", saved);
  await dropSuspendedSegment(tx, order, [saved]); // staff acted on it: the order no longer says it waits for the hold
  return { giftCard: presentGiftCard(saved) };
}
