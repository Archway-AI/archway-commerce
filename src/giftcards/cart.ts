// Gift cards on a cart (the Storefront API's cartGiftCardCodesAdd, cartGiftCardCodesUpdate, cartGiftCardCodesRemove and CartInput.giftCardCodes).
// The cart keeps the keys for the codes it applied. The Rust engine takes the cards' balances as a payment after tax and
// shipping (src/pricing): this file only decides which cards are on the cart.
import { inboundGid } from "../format.ts";
import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { giftCards } from "../db/schema.ts";
import { cardsByApplicationKeys, codeHash, MAX_CARDS_PER_CART, normalizeCode, spendable, validCode } from "./store.ts";

export type GiftCardChange =
  | { kind: "set"; codes: string[] }
  | { kind: "add"; codes: string[] }
  | { kind: "remove"; appliedGiftCardIds: string[] };

export type CartUserError = { code: string; message: string; field: string[] };
const error = (field: string[], message: string, code = "INVALID"): CartUserError => ({ code, message, field });
export const giftCardRemovedMessage = "A gift card was removed because its code changed. Review your cart and enter the new code if you have it.";

/** Failed guesses per ten minutes from one address that relays shoppers (a storefront server), or claims to. */
export const RELAY_LIMIT = 600;

const APPLIED_GID = /^gid:\/\/shopify\/AppliedGiftCard\/(\d{1,19})$/;

/**
 * Works out the cart's new list of gift card keys. A code that is not a card the shop can honour (unknown, switched off, expired, spent, another
 * currency) is left out, with no error, so a guess learns nothing about which codes exist.
 */
export async function applyGiftCards(
  tx: Tx, orgId: string, cart: { id: string; currency: string; giftCardKeys: string[] }, change: GiftCardChange, field: string[], addr: { client?: string; relay?: string } = {}, creating = false, now = new Date(),
): Promise<{ keys: string[] } | CartUserError> {
  if (change.kind === "remove") {
    const cards = await cardsByApplicationKeys(tx, orgId, cart.giftCardKeys);
    const legacyToKey = new Map(cards.map((card) => [String(card.legacyId), card.applicationKey]));
    const drop = new Set<string>();
    for (const [index, applied] of change.appliedGiftCardIds.entries()) {
      const match = APPLIED_GID.exec(inboundGid(applied));
      const key = match ? legacyToKey.get(match[1]) : undefined;
      if (!key) return error(["appliedGiftCardIds", String(index)], "This gift card is not on the cart.");
      drop.add(key);
    }
    return { keys: cart.giftCardKeys.filter((key) => !drop.has(key)) };
  }

  if (change.codes.length > MAX_CARDS_PER_CART) return error(field, `A cart holds at most ${MAX_CARDS_PER_CART} gift cards.`, "MAXIMUM_EXCEEDED");
  if (!change.codes.length) return { keys: change.kind === "set" ? [] : cart.giftCardKeys };
  // Each shopper address has a small bucket. A storefront server relays many shoppers from one address, so a reported buyer address (or none)
  // also counts against the relaying address, with a ceiling no one shopper's mistakes reach. The buyer address is only a claim (the token that
  // allows it is the one browsers hold), and the relay bucket is what bounds a caller that names a new one for every guess. A new cart has no
  // id the shopper holds yet, so its guesses are counted by address only.
  const buckets: { key: string; limit: number }[] = [];
  if (!creating) buckets.push({ key: codeHash("cart/" + cart.id), limit: 10 });
  if (addr.client) buckets.push({ key: codeHash("ip/" + addr.client), limit: 30 });
  if (addr.relay || !addr.client) buckets.push({ key: codeHash("relay/" + (addr.relay ?? "unknown")), limit: RELAY_LIMIT });
  // Purge old buckets in bounded batches. Do not allocate a cart bucket for a
  // failed cart creation: no such cart id will ever be presented again.
  await tx.execute(sql`delete from base.cm__gift_card_guesses where org_id=${orgId} and key_hash in (
    select key_hash from base.cm__gift_card_guesses where org_id=${orgId} and window_start < now()-interval '1 day'
    order by window_start limit 16 for update skip locked)`);
  // The fewest guesses any bucket has left. Every bad code spends one, so a single call cannot test more codes than that.
  let left = Infinity;
  for (const { key, limit } of buckets) {
    const { rows } = await tx.execute<{ failures: number }>(sql`
      insert into base.cm__gift_card_guesses as g (org_id,key_hash,window_start) values (${orgId},${key},now())
      on conflict (org_id,key_hash) do update set
        failures=case when g.window_start <= now()-interval '10 minutes' then 0 else g.failures end,
        window_start=case when g.window_start <= now()-interval '10 minutes' then now() else g.window_start end
      returning failures`);
    left = Math.min(left, limit - rows[0].failures);
  }
  const tooMany = () => error(field, "Too many gift card attempts. Try again later.", "MAXIMUM_EXCEEDED");
  if (left <= 0) return tooMany();
  const found = new Set<string>();
  for (const [index, raw] of change.codes.entries()) {
    const code = normalizeCode(raw);
    const [card] = validCode(code) ? await tx.select().from(giftCards).where(and(eq(giftCards.orgId, orgId), eq(giftCards.codeSha256, codeHash(code)))) : [];
    // Shopify's Storefront API takes a code it cannot honour (unknown, switched off, expired, spent, another currency) without an error: the
    // cart comes back without it (captured as conformance/events fixture 099). The code still spends a guess: a code that is honoured shows
    // in appliedGiftCards, so the answer tells a guesser which codes exist and only the buckets bound the guessing.
    if (!card || !spendable(card, now) || card.currency !== cart.currency) {
      await tx.execute(sql`update base.cm__gift_card_guesses set failures=failures+1 where org_id=${orgId} and key_hash in (${sql.join(buckets.map(b => sql`${b.key}`), sql`, `)})`);
      if (--left <= 0 && index < change.codes.length - 1) return tooMany();
      continue;
    }
    found.add(card.applicationKey);
  }
  if (change.kind === "set") return { keys: [...found] };
  const keys = [...new Set([...cart.giftCardKeys, ...found])];
  if (keys.length > MAX_CARDS_PER_CART && (await cardsByApplicationKeys(tx, orgId, keys)).length > MAX_CARDS_PER_CART) {
    return error(field, `A cart holds at most ${MAX_CARDS_PER_CART} gift cards.`, "MAXIMUM_EXCEEDED");
  }
  return { keys };
}
