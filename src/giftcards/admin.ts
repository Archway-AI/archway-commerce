// Admin routes of gift cards, under /admin/v1/orgs/:orgId. Writes are governed actions (src/governance/actions.ts); the body of an issue follows
// Shopify's GiftCardCreateInput (initialValue, code, expiresOn, note) and its answer GiftCardCreatePayload (giftCard, giftCardCode, userErrors).
// Reads show a card by its id and never by its code: the code is not stored.
import { isPlainAddress, wouldSendTo, type EmailDeps } from "../email/config.ts";
import { giftRecipient, sealGiftCode } from "./mail.ts";
import type { Hono } from "hono";
import { and, eq, sql } from "drizzle-orm";
import type { AdminKit } from "../admin/kit.ts";
import { UserError, object } from "../admin/input.ts";
import { pageArgs, pageOf } from "../admin/paging.ts";
import { credentialOf } from "../governance/auth.ts";
import { isOwnerPerson } from "../governance/port.ts";
import { idempotencyKeyOf } from "../governance/http.ts";
import { giftCardFilters } from "../admin/list-filters.ts";
import { govRequests, shops } from "../db/schema.ts";
import { codeHash, findByCode, giftCardWithLedger, listGiftCards, normalizeCode, parseAmount, parseExpiresOn, parseNote, presentGiftCard, validCode, CODE_MAX, CODE_MIN } from "./store.ts";

export function registerGiftCardRoutes(app: Hono, kit: AdminKit, email?: EmailDeps): void {
  const { db, org, write, read, id, version } = kit;

  // Issue (level 1: a person approves). `code` is optional: without it the server makes one and shows it once, to whoever runs the action.
  app.post(`${org}/gift-cards`, write("cm.gift_card.issue", async (orgId, body, c) => {
    const [shop] = await db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
    if (!shop) throw new UserError(404, "Shop not found");
    const recipientRef = body.recipientAttributes === undefined
      ? body.customerId
      : (body.recipientAttributes as {id?: unknown} | null)?.id;
    if (body.recipientAttributes !== undefined && !recipientRef)
      throw new UserError(400, "A recipient needs a customer ID", {field: "recipientAttributes.id"});
    const recipient = recipientRef == null ? null : await giftRecipient(db, orgId, recipientRef);
    if (recipient && !email?.statusLinkSecret)
      throw new UserError(409, "Configure the customer secret before emailing a gift card", {field: "recipientAttributes"});
    if (recipient && (!isPlainAddress(recipient.email) || !wouldSendTo(email, recipient.email)))
      throw new UserError(409, "Email delivery is unavailable for this recipient", {field: "recipientAttributes.id"});
    // A buyer who sends the card to someone else is told by a receipt (the gift_card_receipt notification); the code goes to the recipient only.
    const buyer = body.buyerCustomerId == null || !recipient ? null : await giftRecipient(db, orgId, body.buyerCustomerId);
    if (buyer && !isPlainAddress(buyer.email)) throw new UserError(409, "Email delivery is unavailable for the buyer", { field: "buyerCustomerId" });
    let sealedCode: string | undefined;
    let codeSha256: string | null = null;
    let lastCharacters: string | null = null;
    if (body.code !== undefined && body.code !== null) {
      const code = typeof body.code === "string" ? normalizeCode(body.code) : "";
      if (!validCode(code)) throw new UserError(400, `code must be ${CODE_MIN} to ${CODE_MAX} letters and digits`);
      codeSha256 = codeHash(code);
      // Reuse the approved envelope on a replay. Sealing the same code again uses a fresh nonce.
      const [prior] = c.req.header("idempotency-key") ? await db.select({
        sealedCode: sql<string | null>`${govRequests.params} #>> '{plan,sealedCode}'`,
      }).from(govRequests).where(and(eq(govRequests.orgId, orgId), eq(govRequests.action, "cm.gift_card.issue"),
        eq(govRequests.requesterId, credentialOf(c).actor.id), eq(govRequests.idempotencyKey, idempotencyKeyOf(c)),
        sql`${govRequests.params} #>> '{plan,codeSha256}' = ${codeSha256}`,
        sql`(${govRequests.params} #>> '{plan,recipientId}') is not distinct from ${recipient?.id ?? null}::text`)) : [];
      if (!prior && await findByCode(db, orgId, code)) throw new UserError(409, "A gift card with that code already exists");
      if (recipient) sealedCode = prior?.sealedCode ?? sealGiftCode(code, orgId + ":" + recipient.id, email?.statusLinkSecret);
      lastCharacters = code.slice(-4);
    }
    const expires = parseExpiresOn(body.expiresOn, "expiresOn");
    if (expires && expires.getTime() <= Date.now()) throw new UserError(400, "expiresOn must be a day that has not ended");
    return {
        plan: {
          initialMinor: parseAmount(body.initialValue, shop.currency, "initialValue"), currency: shop.currency, codeSha256, lastCharacters,
          ...(recipient ? { recipientId: recipient.id, ...(sealedCode ? { sealedCode } : {}), ...(buyer && buyer.id !== recipient.id ? { buyerId: buyer.id } : {}) } : {}),
          expiresAt: expires ? expires.toISOString() : null, note: parseNote(body.note, "note"),
        },
      };
  }));

  app.patch(`${org}/gift-cards/:giftCardId`, write("cm.gift_card.update", async (_orgId, body, c) => {
    const patch: { note?: string | null; expiresAt?: string | null } = {};
    if (body.note !== undefined) patch.note = parseNote(body.note, "note");
    if (body.expiresOn !== undefined) {
      const expires = parseExpiresOn(body.expiresOn, "expiresOn");
      patch.expiresAt = expires ? expires.toISOString() : null;
    }
    if (!Object.keys(patch).length) throw new UserError(400, "Send note or expiresOn");
    return { id: id(c, "giftCardId"), expectedVersion: version(c, body), patch };
  }));

  // Shopify's giftCardDeactivate: for good, and the card keeps its history. A card a live hold only suspended is retired by it (src/giftcards/staff-disable.ts).
  app.post(`${org}/gift-cards/:giftCardId/disable`, write("cm.gift_card.disable", async (_orgId, body, c) => ({ id: id(c, "giftCardId"), expectedVersion: version(c, body) })));

  app.post(`${org}/gift-cards/:giftCardId/reissue-code`, write("cm.giftcard.reissue_code", async (_orgId, body, c) => {
    if (!isOwnerPerson(credentialOf(c).actor)) throw new UserError(403, "Only an owner can reissue a gift card code");
    return { id: id(c, "giftCardId"), expectedVersion: version(c, body) };
  }));

  // Newest first, a page at a time (first/after or limit/cursor, up to 250). `giftCards` carries the last four characters of each code, never the code.
  app.get(`${org}/gift-cards`, read(async (_db, orgId, c) => {
    const { limit, after } = pageArgs(c, 250);
    const where = giftCardFilters((key) => c.req.query(key));
    const { items, pageInfo } = pageOf(await listGiftCards(db, orgId, { limit: limit + 1, after, where }), limit);
    return { giftCards: items, pageInfo };
  }));
  // The balance of a card the caller holds the code of. The code goes in the body, not the address, so it stays out of access logs.
  app.post(`${org}/gift-cards/balance`, read(async (_db, orgId, c) => {
    const body = object(await c.req.json().catch(() => ({})), "body");
    const card = typeof body.code === "string" ? await findByCode(db, orgId, body.code) : null;
    if (!card) throw new UserError(404, "Gift card not found");
    return { giftCard: presentGiftCard(card) };
  }));
  app.get(`${org}/gift-cards/:giftCardId`, read((_db, orgId, c) => giftCardWithLedger(db, orgId, id(c, "giftCardId"), isOwnerPerson(credentialOf(c).actor))));
}
