// The checkout owns its pending debits. A release puts the money back and a commit
// closes the debit with a zero-delta ledger entry and an order payment.
import { negateMinor, sumMinor } from "../money/money.ts";
import { randomUUIDv7 } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Queryable, Tx } from "../db/client.ts";
import { giftCardLedger, giftCards, paymentTransactions } from "../db/schema.ts";
import { lockCard, queueGiftCardEvent, spendable } from "./store.ts";
import type { GiftCard } from "./store.ts";

export async function postGiftEntry(tx: Tx, card: GiftCard, kind: "pending" | "commit" | "release" | "refund", delta: bigint, refType: string, refId: string) {
  const balance = card.balanceMinor + delta;
  const [entry] = await tx.insert(giftCardLedger).values({
    orgId: card.orgId, giftCardId: card.id, id: randomUUIDv7(), kind, amountMinor: delta, balanceAfterMinor: balance, refType, refId,
  }).returning();
  const [saved] = await tx.update(giftCards).set({ balanceMinor: balance, version: card.version + 1, updatedAt: sql`now()` })
    .where(and(eq(giftCards.orgId, card.orgId), eq(giftCards.id, card.id))).returning();
  await queueGiftCardEvent(tx, "gift_cards/update", saved);
  return entry;
}

export class GiftCardCodeChanged extends Error {
  readonly applicationKey: string;
  constructor(applicationKey: string) {
    super("Gift card code changed before the checkout could reserve funds");
    this.applicationKey = applicationKey;
  }
}

export async function holdTender(tx: Tx, orgId: string, checkoutId: string, amounts: (Pick<GiftCard, "id" | "applicationKey"> & { amount: bigint })[]) {
  for (const { id, applicationKey, amount } of amounts.toSorted((a, b) => a.id.localeCompare(b.id))) {
    const card = await lockCard(tx, orgId, id);
    if (card.applicationKey !== applicationKey) throw new GiftCardCodeChanged(applicationKey);
    if (!spendable(card, new Date()) || card.balanceMinor < amount) return false;
    await postGiftEntry(tx, card, "pending", -amount, "checkout", checkoutId);
  }
  return true;
}

/** Caller holds the checkout or order lock. Only pending entries with no terminal entry are actionable. */
export async function finishTender(tx: Tx, orgId: string, checkoutId: string, orderId?: string) {
  const entries = await tx.select().from(giftCardLedger).where(and(eq(giftCardLedger.orgId, orgId),
    eq(giftCardLedger.refType, "checkout"), eq(giftCardLedger.refId, checkoutId))).orderBy(giftCardLedger.giftCardId);
  const closed = new Set(entries.filter(e => e.kind === "release" || e.kind === "commit").map(e => e.giftCardId));
  let captured = 0n;
  for (const hold of entries) {
    if (hold.kind !== "pending" || closed.has(hold.giftCardId)) continue;
    const card = await lockCard(tx, orgId, hold.giftCardId);
    // The commit path holds the order's lock and the release path the checkout's, so both can read the hold as open. Read again under the
    // card's lock: the one that waited sees the other's entry and has nothing to do (db/0019 refuses a second closing entry either way).
    const [ended] = await tx.select({ id: giftCardLedger.id }).from(giftCardLedger).where(and(eq(giftCardLedger.orgId, orgId), eq(giftCardLedger.giftCardId, card.id),
      eq(giftCardLedger.refType, "checkout"), eq(giftCardLedger.refId, checkoutId), inArray(giftCardLedger.kind, ["commit", "release"]))).limit(1);
    if (ended) continue;
    const amount = -hold.amountMinor;
    if (orderId) {
      await postGiftEntry(tx, card, "commit", 0n, "checkout", checkoutId);
      await tx.insert(paymentTransactions).values({ orgId, id: randomUUIDv7(), orderId, kind: "sale", status: "succeeded",
        amountMinor: amount, currency: card.currency, provider: "gift_card", giftCardId: card.id, stripeObjectId: hold.id, providerEventId: checkoutId });
      captured += amount;
    } else {
      await postGiftEntry(tx, card, "release", amount, "checkout", checkoutId);
    }
  }
  return captured;
}

function checkoutEntries(db: Queryable, orgId: string, checkoutId: string) {
  return db.select({ kind: giftCardLedger.kind, giftCardId: giftCardLedger.giftCardId, amountMinor: giftCardLedger.amountMinor })
    .from(giftCardLedger).where(and(eq(giftCardLedger.orgId, orgId),
      eq(giftCardLedger.refType, "checkout"), eq(giftCardLedger.refId, checkoutId)));
}

export async function heldTender(tx: Tx, orgId: string, checkoutId: string): Promise<bigint> {
  return heldAmount(await checkoutEntries(tx, orgId, checkoutId).for("update"));
}

export async function readHeldTender(db: Queryable, orgId: string, checkoutId: string): Promise<bigint> {
  return heldAmount(await checkoutEntries(db, orgId, checkoutId));
}

function heldAmount(entries: Pick<typeof giftCardLedger.$inferSelect, "kind" | "giftCardId" | "amountMinor">[]) {
  const closed = new Set(entries.filter(e => e.kind === "release" || e.kind === "commit").map(e => e.giftCardId));
  return negateMinor(sumMinor(entries.filter(e => e.kind === "pending" && !closed.has(e.giftCardId)).map(e => e.amountMinor)));
}
