// Gift cards: the rows, the code rules, and the one primitive that takes money off a card.
//
// A code is a bearer secret, so it is stored as its sha256 and shown once, when the card is issued (like a client secret: governance keeps
// it out of the stored request). Every change of a balance is a row of cm__gift_card_ledger in the same transaction as the change, and the
// database refuses a balance below zero or above the first value (db/0011_returns_giftcards.sql).
import { queueNotice } from "../email/notice-queue.ts";
import { createHash, randomInt, randomUUIDv7 } from "node:crypto";
import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { allocateLegacyIds } from "../admin/catalog.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { giftCardLedger, giftCards, govRequests, outbox, refundPlans } from "../db/schema.ts";
import { giftRecipient, openGiftCode, sealGiftCode } from "./mail.ts";
import { fractionDigits, gid, iso, money } from "../format.ts";

export type GiftCard = typeof giftCards.$inferSelect;
export type LedgerRow = typeof giftCardLedger.$inferSelect;

export const GIFT_CARD_TOPICS = ["gift_cards/create", "gift_cards/update", "gift_cards/disable"] as const;
export type GiftCardTopic = (typeof GIFT_CARD_TOPICS)[number];

/** The most gift cards one cart holds. */
export const MAX_CARDS_PER_CART = 10;
/** The largest first value of a card, in minor units. */
export const MAX_INITIAL_MINOR = 1_000_000_000;

// ---- codes --------------------------------------------------------------------------------------------------------

/** No 0, O, 1, I or L: a code read aloud or typed from a card keeps its meaning. 31 characters, so 16 of them carry about 79 bits. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const GENERATED_LENGTH = 16;
/** Shopify allows 8 to 20 characters. Archway asks for 12 at least: a code is reachable from the public cart, so a short one can be guessed. */
export const CODE_MIN = 12;
export const CODE_MAX = 20;

/** The form a code is compared in: upper case, without spaces and dashes. */
export const normalizeCode = (raw: string): string => raw.replace(/[\s-]+/g, "").toUpperCase();
export const codeHash = (normalized: string): string => createHash("sha256").update(normalized, "utf8").digest("hex");
export const validCode = (normalized: string): boolean => normalized.length >= CODE_MIN && normalized.length <= CODE_MAX && /^[A-Z0-9]+$/.test(normalized);

/** A new code: 16 random characters, shown in groups of four. */
export function generateCode(): { normalized: string; display: string } {
  let normalized = "";
  for (let i = 0; i < GENERATED_LENGTH; i++) normalized += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return { normalized, display: normalized.match(/.{4}/g)!.join("-") };
}

// ---- input --------------------------------------------------------------------------------------------------------

/** "25", "25.5" and "25.50" are 2550 minor units in a two-decimal currency. More fractional digits than the currency has are refused, never rounded. */
export function parseAmount(value: unknown, currency: string, field: string): number {
  const text = typeof value === "number" && Number.isFinite(value) ? String(value) : value;
  const digits = fractionDigits(currency);
  const match = typeof text === "string" ? /^(\d{1,12})(?:\.(\d{1,12}))?$/.exec(text.trim()) : null;
  if (!match) throw new UserError(400, `${field} must be a positive amount such as "25.00"`);
  const fraction = match[2] ?? "";
  if (fraction.length > digits && /[1-9]/.test(fraction.slice(digits))) throw new UserError(400, `${field} has more decimals than ${currency} allows`);
  const minor = Number(BigInt(match[1]) * 10n ** BigInt(digits) + BigInt(fraction.slice(0, digits).padEnd(digits, "0") || "0"));
  if (!Number.isSafeInteger(minor) || minor <= 0 || minor > MAX_INITIAL_MINOR) throw new UserError(400, `${field} must be more than zero and at most ${money(MAX_INITIAL_MINOR, currency).amount}`);
  return minor;
}

/** Shopify's `expiresOn` is a date. The card works through that day, so it expires at the start of the day after (UTC). */
export function parseExpiresOn(value: unknown, field: string): Date | null {
  if (value === null || value === undefined) return null;
  const match = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  const start = match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : NaN;
  const date = new Date(start);
  if (!match || Number.isNaN(start) || date.getUTCDate() !== Number(match[3])) throw new UserError(400, `${field} must be a date such as 2027-01-31`);
  return new Date(start + 86_400_000);
}

export const parseNote = (value: unknown, field: string): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || value.length > 1000 || value.includes("\0")) throw new UserError(400, `${field} must be text of at most 1000 characters`);
  return value.trim() || null;
};

// ---- presentation -------------------------------------------------------------------------------------------------

/** A card as the admin API shows it, in the fields of Shopify's GiftCard. The code is never part of it: only its last four characters. */
export function presentGiftCard(card: GiftCard, now = new Date()) {
  const expired = card.expiresAt !== null && card.expiresAt <= now;
  return {
    id: card.id,
    legacyResourceId: String(card.legacyId),
    admin_graphql_api_id: gid("GiftCard", card.legacyId),
    lastCharacters: card.lastCharacters,
    maskedCode: `•••• •••• •••• ${card.lastCharacters}`,
    initialValue: money(card.initialMinor, card.currency),
    balance: money(card.balanceMinor, card.currency),
    enabled: card.status === "active",
    expired,
    expiresOn: card.expiresAt ? new Date(card.expiresAt.getTime() - 86_400_000).toISOString().slice(0, 10) : null,
    note: card.note,
    deactivatedAt: card.disabledAt ? iso(card.disabledAt) : null,
    // Archway's own: the order whose live hold only suspended this card (src/giftcards/products.ts voidCardsForHold). A clean release of that hold
    // makes it work again; a disable (src/giftcards/staff-disable.ts) retires it for good. Null for any other card.
    heldForOrder: card.voidedForOrder,
    createdAt: iso(card.createdAt),
    updatedAt: iso(card.updatedAt),
    version: card.version,
  };
}

export function presentLedgerRow(row: LedgerRow, currency: string) {
  return {
    id: row.id, kind: row.kind, amount: money(row.amountMinor, currency), balanceAfter: money(row.balanceAfterMinor, currency),
    ref: row.refType === null ? null : { type: row.refType, id: row.refId }, createdAt: iso(row.createdAt),
  };
}

/** A card can pay for something when it is switched on, has not expired and has money on it. */
export const spendable = (card: Pick<GiftCard, "status" | "expiresAt" | "balanceMinor">, now: Date) =>
  card.status === "active" && (card.expiresAt === null || card.expiresAt > now) && card.balanceMinor > 0n;

// ---- outbox -------------------------------------------------------------------------------------------------------

/** A card in the shape of a `gift_cards/*` webhook: Shopify's fields Archway has, and never the code. */
export const giftCardPayload = (card: GiftCard) => ({
  id: Number(card.legacyId), admin_graphql_api_id: gid("GiftCard", card.legacyId), balance: money(card.balanceMinor, card.currency).amount,
  currency: card.currency, initial_value: money(card.initialMinor, card.currency).amount, last_characters: card.lastCharacters,
  note: card.note, expires_on: card.expiresAt ? new Date(card.expiresAt.getTime() - 86_400_000).toISOString().slice(0, 10) : null,
  disabled_at: card.disabledAt ? card.disabledAt.toISOString() : null, created_at: card.createdAt.toISOString(), updated_at: card.updatedAt.toISOString(),
});

export const queueGiftCardEvent = (tx: Tx, topic: GiftCardTopic, card: GiftCard, delivery?: {emailRecipient: string; emailEnvelope: string}) =>
  tx.insert(outbox).values({ orgId: card.orgId, id: randomUUIDv7(), topic, payload: giftCardPayload(card), ...delivery });

// ---- writes -------------------------------------------------------------------------------------------------------

export type IssuePlan = {
  initialMinor: number; currency: string;
  /** The hash and last characters of a code the caller chose; both null when the server generates the code. */
  codeSha256: string | null; lastCharacters: string | null;
  expiresAt: string | null; note: string | null;
  recipientId?: string; sealedCode?: string;
  /** The customer who bought the card for someone else: told by a receipt, never given the code. */
  buyerId?: string;
};

/** Reads a stored plan back and refuses one the planner would not have made. */
export function checkedIssuePlan(raw: unknown): IssuePlan {
  const plan = (raw ?? {}) as Record<string, unknown>;
  const { initialMinor, currency, codeSha256, lastCharacters, expiresAt, note } = plan;
  if (typeof initialMinor !== "number" || !Number.isSafeInteger(initialMinor) || initialMinor <= 0 || initialMinor > MAX_INITIAL_MINOR) throw new UserError(400, "initialMinor is not a valid amount");
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) throw new UserError(400, "currency must be a three-letter code");
  if ((codeSha256 === null) !== (lastCharacters === null)) throw new UserError(400, "the code hash and its last characters go together");
  if (codeSha256 !== null && (typeof codeSha256 !== "string" || !/^[0-9a-f]{64}$/.test(codeSha256) || typeof lastCharacters !== "string" || lastCharacters.length !== 4)) throw new UserError(400, "the code hash is not a sha-256 hash");
  if (expiresAt !== null && (typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt)))) throw new UserError(400, "expiresAt must be a time");
  return {
    ...(typeof plan.recipientId === "string" ? {recipientId: plan.recipientId} : {}),
    ...(typeof plan.sealedCode === "string" ? {sealedCode: plan.sealedCode} : {}),
    ...(typeof plan.buyerId === "string" ? {buyerId: plan.buyerId} : {}),
    initialMinor, currency, codeSha256: codeSha256 as string | null, lastCharacters: lastCharacters as string | null,
    expiresAt: expiresAt as string | null, note: parseNote(note, "note"),
  };
}

/**
 * Issues a card with its first ledger row. A generated code goes to the recipient by email, or to the caller once when the card has no recipient.
 * The card row holds the hash. `requestId` is the governance request that issued it, so a replayed request cannot issue a second card.
 */
export async function issueGiftCard(tx: Tx, orgId: string, plan: IssuePlan, issuedBy: string, requestId: string, mailSecret?: string): Promise<{ card: GiftCard; code: string | null }> {
  const [existing] = await tx.select({ id: giftCardLedger.giftCardId }).from(giftCardLedger)
    .where(and(eq(giftCardLedger.orgId, orgId), eq(giftCardLedger.kind, "issue"), eq(giftCardLedger.refType, "gov_request"), eq(giftCardLedger.refId, requestId)));
  if (existing) throw new UserError(409, "This request already issued a gift card");

  const generated = plan.codeSha256 === null ? generateCode() : null;
  const hash = plan.codeSha256 ?? codeHash(generated!.normalized);
  const last = plan.lastCharacters ?? generated!.normalized.slice(-4);
  const [taken] = await tx.select({ id: giftCards.id }).from(giftCards).where(and(eq(giftCards.orgId, orgId), eq(giftCards.codeSha256, hash)));
  if (taken) throw new UserError(409, "A gift card with that code already exists");

  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const now = new Date();
  const [card] = await tx.insert(giftCards).values({
    orgId, id: randomUUIDv7(), legacyId, codeSha256: hash, lastCharacters: last, currency: plan.currency, initialMinor: BigInt(plan.initialMinor),
    balanceMinor: BigInt(plan.initialMinor), note: plan.note, expiresAt: plan.expiresAt ? new Date(plan.expiresAt) : null, issuedBy, createdAt: now, updatedAt: now,
  }).returning();
  await tx.insert(giftCardLedger).values({
    orgId, id: randomUUIDv7(), giftCardId: card.id, kind: "issue", amountMinor: card.initialMinor, balanceAfterMinor: card.initialMinor,
    refType: "gov_request", refId: requestId, createdAt: now,
  });
  let delivery;
  if (plan.recipientId) {
    const recipient = await giftRecipient(tx, orgId, plan.recipientId);
    const code = generated?.display ?? openGiftCode(plan.sealedCode ?? "", orgId + ":" + recipient.id, mailSecret);
    if (codeHash(normalizeCode(code)) !== hash) throw new UserError(400, "The recipient code does not match the card");
    delivery = { emailRecipient: recipient.id, emailEnvelope: sealGiftCode(code, orgId + ":" + card.legacyId + ":" + recipient.id, mailSecret) };
  }
  await queueGiftCardEvent(tx, "gift_cards/create", card, delivery);
  // The buyer of a gift for someone else gets a receipt that names the recipient; the code goes only to the recipient.
  if (plan.recipientId && plan.buyerId && plan.buyerId !== plan.recipientId) {
    await queueNotice(tx, orgId, "gift_cards/receipt", { id: String(card.legacyId), buyer_id: plan.buyerId, recipient_id: plan.recipientId }, { emailRecipient: plan.buyerId });
  }
  return { card, code: delivery ? null : generated?.display ?? null };
}

/** Replaces the bearer code. The old code stops matching as soon as the transaction commits. */
export async function rekeyGiftCard(tx: Tx, orgId: string, id: string): Promise<{ card: GiftCard; code: string }> {
  const generated = generateCode();
  const [card] = await tx.update(giftCards).set({ codeSha256: codeHash(generated.normalized), lastCharacters: generated.normalized.slice(-4), updatedAt: new Date(),
    version: sql`${giftCards.version} + 1` }).where(and(eq(giftCards.orgId, orgId), eq(giftCards.id, id))).returning();
  if (!card) throw new UserError(404, "Gift card not found");
  await queueGiftCardEvent(tx, "gift_cards/update", card);
  return { card, code: generated.display };
}

async function refundCodeRecoverable(db: Queryable, orgId: string, giftCardId: string) {
  const [plan] = await db.select({ shown: refundPlans.codeShown, status: govRequests.status }).from(refundPlans)
    .innerJoin(govRequests, and(eq(govRequests.orgId, refundPlans.orgId), eq(govRequests.id, refundPlans.requestId)))
    .where(and(eq(refundPlans.orgId, orgId), eq(refundPlans.replacementGiftCardId, giftCardId)));
  // Older versions could fail a funded refund before showing its code. A failed request cannot run again.
  return plan?.shown === true || plan?.status === "failed";
}

export async function reissueRefundCode(tx: Tx, orgId: string, id: string, expected: number) {
  const card = await lockCard(tx, orgId, id);
  if (card.version !== expected) throw new UserError(409, `This gift card changed (it is at version ${card.version}, you sent ${expected}). Read it again.`);
  if (!await refundCodeRecoverable(tx, orgId, id)) throw new UserError(409, "A replacement card can receive a new code once its refund has ended");
  return rekeyGiftCard(tx, orgId, id);
}

export async function lockCard(tx: Tx, orgId: string, id: string): Promise<GiftCard> {
  const [card] = await tx.select().from(giftCards).where(and(eq(giftCards.orgId, orgId), eq(giftCards.id, id))).for("update");
  if (!card) throw new UserError(404, "Gift card not found");
  return card;
}

export async function updateGiftCard(tx: Tx, orgId: string, id: string, expected: number, patch: { note?: string | null; expiresAt?: string | null }) {
  const card = await lockCard(tx, orgId, id);
  if (card.version !== expected) throw new UserError(409, `This gift card changed (it is at version ${card.version}, you sent ${expected}). Read it again.`);
  const [saved] = await tx.update(giftCards).set({
    ...(patch.note !== undefined ? { note: patch.note } : {}),
    ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt === null ? null : new Date(patch.expiresAt) } : {}),
    version: card.version + 1, updatedAt: sql`now()`,
  }).where(and(eq(giftCards.orgId, orgId), eq(giftCards.id, id))).returning();
  await queueGiftCardEvent(tx, "gift_cards/update", saved);
  return { giftCard: presentGiftCard(saved) };
}

/** Switches a card off for good (Shopify's giftCardDeactivate). Its balance stays on the row and in the ledger; nothing can spend it. */
export async function disableGiftCard(tx: Tx, orgId: string, id: string, expected: number) {
  const card = await lockCard(tx, orgId, id);
  if (card.version !== expected) throw new UserError(409, `This gift card changed (it is at version ${card.version}, you sent ${expected}). Read it again.`);
  if (card.status === "disabled") throw new UserError(409, "This gift card is already disabled");
  const [saved] = await tx.update(giftCards).set({ status: "disabled", disabledAt: sql`now()`, version: card.version + 1, updatedAt: sql`now()` })
    .where(and(eq(giftCards.orgId, orgId), eq(giftCards.id, id))).returning();
  await queueGiftCardEvent(tx, "gift_cards/disable", saved);
  return { giftCard: presentGiftCard(saved) };
}

export type Spend = { type: string; id: string };
export type Redeemed = { amountMinor: bigint; balanceAfterMinor: bigint; replayed: boolean };

/**
 * Takes `amountMinor` off a card for one cause (`ref`), in the caller's transaction: it locks the card row, checks that the card can pay and has
 * the money, writes the ledger row and the new balance together. The same card and cause never spends twice: the ledger's unique index on
 * (card, kind, ref) turns a repeat into the first answer. Lock order: cards after inventory and discount codes, in id order when several.
 */
export async function redeemGiftCard(tx: Tx, orgId: string, id: string, amountMinor: bigint, ref: Spend, now = new Date()): Promise<Redeemed> {
  if (amountMinor <= 0n) throw new UserError(400, "The amount to redeem must be more than zero");
  const card = await lockCard(tx, orgId, id);
  const [again] = await tx.select().from(giftCardLedger).where(and(
    eq(giftCardLedger.orgId, orgId), eq(giftCardLedger.giftCardId, id), eq(giftCardLedger.kind, "redeem"), eq(giftCardLedger.refType, ref.type), eq(giftCardLedger.refId, ref.id),
  ));
  if (again) return { amountMinor: -again.amountMinor, balanceAfterMinor: again.balanceAfterMinor, replayed: true };
  if (!spendable(card, now)) throw new UserError(409, "This gift card cannot be used");
  if (amountMinor > card.balanceMinor) throw new UserError(409, "This gift card does not have enough balance");
  const balance = card.balanceMinor - amountMinor;
  await tx.insert(giftCardLedger).values({ orgId, id: randomUUIDv7(), giftCardId: id, kind: "redeem", amountMinor: -amountMinor, balanceAfterMinor: balance, refType: ref.type, refId: ref.id, createdAt: now });
  const [saved] = await tx.update(giftCards).set({ balanceMinor: balance, version: card.version + 1, updatedAt: sql`now()` })
    .where(and(eq(giftCards.orgId, orgId), eq(giftCards.id, id))).returning();
  await queueGiftCardEvent(tx, "gift_cards/update", saved);
  return { amountMinor, balanceAfterMinor: balance, replayed: false };
}

// ---- reads --------------------------------------------------------------------------------------------------------

export async function findByCode(db: Queryable, orgId: string, raw: string): Promise<GiftCard | null> {
  const code = normalizeCode(raw);
  if (!validCode(code)) return null;
  const [card] = await db.select().from(giftCards).where(and(eq(giftCards.orgId, orgId), eq(giftCards.codeSha256, codeHash(code))));
  return card ?? null;
}

/** Newest first. `limit` is how many rows to fetch (the route asks for one more than it shows); `after` is the id of the last card the caller saw. */
export async function listGiftCards(db: Queryable, orgId: string, opts: { limit: number; after?: string | undefined; where?: import("drizzle-orm").SQL }) {
  const rows = await db.select().from(giftCards)
    .where(and(eq(giftCards.orgId, orgId), opts.after ? lt(giftCards.id, opts.after) : undefined, opts.where))
    .orderBy(desc(giftCards.id)).limit(opts.limit);
  return rows.map((card) => presentGiftCard(card));
}

export async function giftCardWithLedger(db: Queryable, orgId: string, id: string, owner: boolean) {
  const [card] = await db.select().from(giftCards).where(and(eq(giftCards.orgId, orgId), eq(giftCards.id, id)));
  if (!card) throw new UserError(404, "Gift card not found");
  const rows = await db.select().from(giftCardLedger).where(and(eq(giftCardLedger.orgId, orgId), eq(giftCardLedger.giftCardId, id)))
    .orderBy(asc(giftCardLedger.createdAt), asc(giftCardLedger.id));
  return { giftCard: presentGiftCard(card), ledger: rows.map((row) => presentLedgerRow(row, card.currency)),
    canReissueCode: owner && await refundCodeRecoverable(db, orgId, id) };
}

export const cardsByIds = (db: Queryable, orgId: string, ids: string[]) =>
  ids.length ? db.select().from(giftCards).where(and(eq(giftCards.orgId, orgId), inArray(giftCards.id, ids))) : Promise.resolve([] as GiftCard[]);

export const cardsByApplicationKeys = (db: Queryable, orgId: string, keys: string[]) =>
  keys.length ? db.select().from(giftCards).where(and(eq(giftCards.orgId, orgId), inArray(giftCards.applicationKey, keys))) : Promise.resolve([] as GiftCard[]);
