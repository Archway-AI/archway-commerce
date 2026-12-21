// A shop discount code on a subscription contract (CORE-SUB-2 item 3: subscriptionDraftDiscountCodeApply, subscriptionDraftDiscountRemove).
//
//   apply     a draft edit: the code is checked against the shop's data and the draft's lines, and a pending row is written. Nothing else changes.
//   remove    a draft edit: a pending row of the draft is deleted; a discount the contract has is listed on the draft, to go at its commit.
//   commit    in the draft's commit (drafts.ts commitDraft), under the contract's lock: what the code takes off a cycle of the draft's lines, worked out
//             by the pricing engine, becomes a Stripe amount_off coupon (duration forever) on the subscription, in the commit's one update; a removed
//             or spent discount leaves Stripe there too.
//   renewal   each paid cycle that Stripe billed with the discount counts one use (webhooks.ts createRecurringOrder). At the limit the discount is
//             spent: its coupon is taken off the Stripe subscription after the event's commit (detachSpentDiscounts), keyed by the discount, so the
//             next cycle bills full price. A webhook redelivery or a replay runs that step again until it succeeds.
//
// No amount is worked out here: the engine (src/pricing) says what a code takes off each line, as it does for a cart. One discount per contract:
// Stripe carries it as the subscription's one coupon.
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { storedCodeAs } from "../cart/store.ts";
import { STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { withTx } from "../db/client.ts";
import type { Db, Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import * as cm from "../db/schema.ts";
import type { SubscriptionDiscountAllocation, SubscriptionDraftLine } from "../db/schema.ts";
import { priceRequest, toEngineTime } from "../pricing/engine.ts";
import type { DiscountRejection, EngineDiscount } from "../pricing/engine.ts";
import { discountToEngine } from "../pricing/load.ts";
import type { ContractRow } from "./contracts.ts";

export type SubscriptionDiscountRow = typeof cm.subscriptionDiscounts.$inferSelect;
type DraftRow = typeof cm.subscriptionDrafts.$inferSelect;
type Line = Pick<SubscriptionDraftLine, "lineId" | "productId" | "quantity" | "unitMinor" | "requiresShipping">;

const refuse = (field: string[], message: string, code: string): never => {
  throw new WriteError(422, message, [{ field, message, code }]);
};

const ONE_AT_A_TIME = "A subscription contract takes one discount: remove the one it has first";

// ---- the code's terms --------------------------------------------------------------------------------

/**
 * The code as it stays on a contract once applied: what it takes off and from which lines. Its dates, usage limit and customer rules were judged
 * when it was applied; a contract keeps its discount whatever later happens to the code.
 */
const termsOf = (code: typeof cm.discountCodes.$inferSelect): EngineDiscount =>
  ({ ...discountToEngine(code), active: true, startsAt: null, endsAt: null, usageLimit: null, usedCount: 0, oncePerCustomer: false, customerIds: [] });

/** Terms as jsonb holds them (money as decimal strings), and back. */
const storeTerms = (terms: EngineDiscount): Record<string, unknown> => JSON.parse(JSON.stringify(terms, (_k, v) => typeof v === "bigint" ? v.toString() : v));
const readTerms = (stored: Record<string, unknown>): EngineDiscount =>
  Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, k.endsWith("Minor") && typeof v === "string" ? BigInt(v) : v])) as EngineDiscount;

/** Whether two JSON values are equal whatever the order of their keys (jsonb keeps its own order). */
const sameJson = (a: unknown, b: unknown): boolean => {
  const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
};

/** What a discount takes off, as Shopify's SubscriptionDiscountValue and an order's discount row show it. */
export function discountValue(row: SubscriptionDiscountRow): { kind: "percentage"; percentOff: string; percentage: number } | { kind: "fixed_amount"; amountMinor: bigint; currency: string } {
  const terms = readTerms(row.terms);
  if (terms.kind === "fixed_amount") return { kind: "fixed_amount", amountMinor: terms.amountMinor!, currency: terms.currency!.trim() };
  const basisPoints = terms.basisPoints ?? 0;
  return { kind: "percentage", percentOff: (basisPoints / 100).toFixed(2), percentage: Math.round(basisPoints / 100) };
}

/** Whether the code is for every line (Shopify's entitledLines.all). */
export const appliesToAll = (row: SubscriptionDiscountRow) => readTerms(row.terms).appliesTo === "all";

// ---- what a code takes off ---------------------------------------------------------------------------

type Quote = { applicable: boolean; reason: DiscountRejection | null; amountMinor: bigint; allocations: SubscriptionDiscountAllocation[] };

/** What the pricing engine takes off a cycle of these lines with this discount, and off each line. */
async function quote(tx: Tx, orgId: string, lines: readonly Line[], currency: string, discount: EngineDiscount, customerId: string, now: Date, usedDiscountIds: string[] = []): Promise<Quote> {
  const productIds = [...new Set(lines.map((l) => l.productId))];
  const memberships = productIds.length ? await tx.select({ productId: cm.collectionProducts.productId, collectionId: cm.collectionProducts.collectionId })
    .from(cm.collectionProducts).where(and(eq(cm.collectionProducts.orgId, orgId), inArray(cm.collectionProducts.productId, productIds))) : [];
  const collectionsOf = (productId: string) => memberships.filter((m) => m.productId === productId).map((m) => m.collectionId);
  const priced = priceRequest({
    currency: currency.trim(), now: toEngineTime(now), codes: discount.code ? [discount.code] : [], discounts: [discount], customer: { id: customerId, usedDiscountIds },
    lines: lines.map((l) => ({ id: l.lineId, quantity: l.quantity, unitMinor: BigInt(l.unitMinor), productId: l.productId, collectionIds: collectionsOf(l.productId), requiresShipping: l.requiresShipping })),
  });
  const result = priced.discounts.find((d) => d.id === discount.id);
  const allocations = priced.lines.flatMap((l) => {
    const amount = l.allocations.find((a) => a.discountId === discount.id)?.amountMinor ?? 0n;
    return amount > 0n ? [{ lineId: l.id, amountMinor: amount.toString() }] : [];
  });
  return { applicable: result?.applicable ?? false, reason: result?.reason ?? "DISCOUNT_NOT_FOUND", amountMinor: priced.discountMinor, allocations };
}

const REASONS: Partial<Record<DiscountRejection, [string, string]>> = {
  DISCOUNT_NOT_FOUND: ["Discount code does not exist", "INVALID"],
  DISCOUNT_CURRENTLY_INACTIVE: ["This discount code is not active now", "INVALID"],
  DISCOUNT_USAGE_LIMIT_REACHED: ["This discount code has reached its usage limit", "INVALID"],
  DISCOUNT_NO_ENTITLED_LINE_ITEMS: ["This discount code applies to none of the subscription's lines", "NO_ENTITLED_LINES"],
  DISCOUNT_CUSTOMER_NOT_ELIGIBLE: ["This discount code is not for this customer", "INVALID"],
  DISCOUNT_CUSTOMER_USAGE_LIMIT_REACHED: ["This discount code is for one use per customer, and this customer has used it", "INVALID"],
};

/**
 * The codes a customer has used, for "once per customer": on an order that was not cancelled (as a cart prices them, src/pricing/load.ts; a renewal
 * order carries its contract's code too), and on any of their contracts whose commit put the code on (active, spent or removed since).
 */
async function usedCodeIds(tx: Tx, orgId: string, customerId: string): Promise<string[]> {
  const od = cm.orderDiscounts;
  const o = cm.orders;
  const byOrders = await tx.selectDistinct({ id: od.discountCodeId }).from(od).innerJoin(o, and(eq(o.orgId, od.orgId), eq(o.id, od.orderId)))
    .where(and(eq(od.orgId, orgId), eq(o.customerId, customerId), ne(o.status, "cancelled"), isNotNull(od.discountCodeId)));
  const t = cm.subscriptionDiscounts;
  const k = cm.subscriptionContracts;
  const byContracts = await tx.selectDistinct({ id: t.discountCodeId }).from(t).innerJoin(k, and(eq(k.orgId, t.orgId), eq(k.id, t.contractId)))
    .where(and(eq(t.orgId, orgId), eq(k.customerId, customerId), isNotNull(t.committedAt)));
  return [...new Set([...byOrders, ...byContracts].flatMap((r) => (r.id ? [r.id] : [])))];
}

// ---- the draft ---------------------------------------------------------------------------------------

/** The discounts a draft shows: the contract's, less those the draft removes, and the codes the draft applied. */
export async function draftDiscounts(db: Db | Tx, orgId: string, draft: DraftRow): Promise<SubscriptionDiscountRow[]> {
  return withOrg(orgId, async () => {
    const t = cm.subscriptionDiscounts;
    const rows = await db.select().from(t).where(and(eq(t.orgId, orgId), or(
      and(eq(t.draftId, draft.id), eq(t.status, "pending")),
      draft.contractId ? and(eq(t.contractId, draft.contractId), eq(t.status, "active")) : sql`false`,
    ))).orderBy(t.createdAt, t.id);
    return rows.filter((r) => !draft.removedDiscountIds.includes(r.id));
  });
}

/** The discount a contract has (Shopify's SubscriptionContract.discounts). */
export async function contractDiscounts(db: Db | Tx, orgId: string, contractId: string): Promise<SubscriptionDiscountRow[]> {
  return withOrg(orgId, async () => {
    const t = cm.subscriptionDiscounts;
    return db.select().from(t).where(and(eq(t.orgId, orgId), eq(t.contractId, contractId), eq(t.status, "active"))).orderBy(t.createdAt, t.id);
  });
}

/**
 * Applies a shop code to an open draft of a contract: refused unless the code exists, is a percentage or fixed amount code with a recurring cycle limit,
 * is in the contract's currency, is active now, and takes something off the draft's lines. Writes the draft's pending row only.
 */
export async function applyDiscountCode(tx: Tx, orgId: string, draft: DraftRow, contract: ContractRow, redeemCode: string, now: Date, id: string = randomUUID()): Promise<SubscriptionDiscountRow> {
  const field = ["redeemCode"];
  if (draft.proposal) return refuse(field, "Discount codes on a new subscription contract are not supported yet", "INVALID");
  const c = cm.discountCodes;
  // As a cart reads an entered code (cart/store.ts): only a spelling that is the stored code in both folds is that code.
  const entered = storedCodeAs(redeemCode.trim());
  if (entered === undefined) return refuse(field, "Discount code does not exist", "INVALID");
  const [code] = await tx.select().from(c).where(and(eq(c.orgId, orgId), eq(c.method, "code"), eq(c.code, entered)));
  if (!code) {
    // A discount's bulk codes (cm__discount_redeem_codes) count their uses at checkout; a contract takes a discount by its own code only.
    const r = cm.discountRedeemCodes;
    const [bulk] = await tx.select({ code: r.code, of: c.code }).from(r).innerJoin(c, and(eq(c.orgId, r.orgId), eq(c.id, r.discountId)))
      .where(and(eq(r.orgId, orgId), eq(c.method, "code"), eq(r.code, entered)));
    if (bulk) return refuse(field, `${bulk.code} is one of the bulk codes of discount ${bulk.of}: a subscription contract takes a discount by its own code`, "INVALID");
    return refuse(field, "Discount code does not exist", "INVALID");
  }
  if (code.kind !== "percentage" && code.kind !== "fixed_amount") return refuse(field, "Only a percentage or a fixed amount code can go on a subscription contract", "INVALID");
  if (code.recurringCycleLimit === null) {
    return refuse(field, "This discount code has no recurring cycle limit: set recurringCycleLimit (0 for every cycle) to use it on a subscription contract", "INVALID");
  }
  const currency = contract.currency.trim();
  if (code.kind === "fixed_amount" && code.currency?.trim() !== currency) {
    return refuse(field, `This discount code takes an amount off in ${code.currency?.trim()}; the subscription contract bills in ${currency}`, "INVALID");
  }
  if ((await draftDiscounts(tx, orgId, draft)).length) return refuse(field, ONE_AT_A_TIME, "TOO_MANY_DISCOUNTS");
  const live = discountToEngine(code);
  const q = await quote(tx, orgId, draft.lines, currency, live, contract.customerId, now, await usedCodeIds(tx, orgId, contract.customerId));
  if (!q.applicable || q.amountMinor <= 0n) {
    const [message, errorCode] = REASONS[q.reason ?? "DISCOUNT_NO_ENTITLED_LINE_ITEMS"] ?? [`This discount code does not apply to this subscription contract (${q.reason})`, "INVALID"];
    return refuse(field, message, errorCode);
  }
  const [row] = await tx.insert(cm.subscriptionDiscounts).values({
    orgId, id, billingEngine: contract.billingEngine, contractId: contract.id, draftId: draft.id, discountCodeId: code.id, code: code.code!, terms: storeTerms(termsOf(code)),
    recurringCycleLimit: code.recurringCycleLimit, amountMinor: q.amountMinor, allocations: q.allocations, status: "pending", createdAt: now,
  }).returning();
  return row;
}

/**
 * Removes a discount from an open draft: a code the draft applied goes at once; a discount the contract has is listed on the draft (the caller writes
 * `removedDiscountIds`) and goes at the commit. Returns whether the contract's own discount was listed.
 */
export async function removeDraftDiscount(tx: Tx, orgId: string, draft: DraftRow, discountId: string): Promise<{ fromContract: boolean }> {
  const row = (await draftDiscounts(tx, orgId, draft)).find((r) => r.id === discountId);
  if (!row) return refuse(["discountId"], "This draft has no discount with this id", "INVALID");
  if (row.status === "active") return { fromContract: true };
  const t = cm.subscriptionDiscounts;
  await tx.delete(t).where(and(eq(t.orgId, orgId), eq(t.id, row.id), eq(t.status, "pending")));
  return { fromContract: false };
}

// ---- the commit --------------------------------------------------------------------------------------

/** Whether the Stripe subscription carries the discount's coupon. */
const onStripe = (r: SubscriptionDiscountRow) => r.billingEngine !== "archway_mit" && r.status === "active" && r.stripeDetachedAt === null;

/**
 * The coupon a contract's discount is at Stripe: `amountMinor` off the lines `lineIds` names, and off nothing else. Stripe spreads an amount_off coupon
 * over every item of the invoice unless its `applies_to.products` lists some, and the shipping is an item: so the coupon is made for the products
 * Stripe bills those lines on (drafts.ts attachCoupon, replaceStripeItems). A Shopify line-item discount never reaches shipping.
 */
export type StripeCoupon = { amountMinor: bigint; lineIds: string[]; currency: string; name: string; metadata: Record<string, string> };

/** The coupon of a discount, as its row says (its amount and its share of each line). */
export const couponOf = (orgId: string, row: SubscriptionDiscountRow, currency: string): StripeCoupon => ({
  amountMinor: row.amountMinor, lineIds: row.allocations.map((a) => a.lineId), currency: currency.trim().toLowerCase(), name: row.code.slice(0, 40),
  metadata: { org_id: orgId, subscription_discount_id: row.id },
});

/**
 * What a draft's commit does to the contract's discount, worked out under the contract's lock before Stripe is asked anything.
 *
 *   newCoupon  the discount is new on the contract or takes another amount off: Stripe needs a new coupon, for the products the lines are billed on.
 *   stripe     what an update that replaces the items sends: the coupon for the new products when a discount stays on, "" to take one off (also
 *              when `owed`: Stripe may hold a coupon the contract has not), undefined when Stripe holds none and gets none.
 *   detach     an update with no items takes the coupon off ("": Stripe holds a coupon the contract no longer bills with).
 *   write      records the outcome in the commit's transaction, with the coupon made (null: none).
 */
export async function planDraftDiscounts(tx: Tx, orgId: string, draft: DraftRow, contract: ContractRow, linesChanged: boolean, owed: boolean, now: Date) {
  const t = cm.subscriptionDiscounts;
  const rows = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.contractId, contract.id),
    or(eq(t.status, "active"), and(eq(t.status, "pending"), eq(t.draftId, draft.id))))).for("update");
  const removed = rows.filter((r) => r.status === "active" && draft.removedDiscountIds.includes(r.id));
  const kept = rows.filter((r) => !removed.includes(r));
  if (kept.length > 1) refuse(["draftId"], ONE_AT_A_TIME, "TOO_MANY_DISCOUNTS");
  // The discount Stripe bills after the commit: the one kept, unless it has discounted all its cycles.
  const live = kept[0] && !kept[0].spentAt ? kept[0] : null;
  if (live?.status === "pending") await takeCodeUse(tx, orgId, live, draft.lines, contract, now);
  // A discount the contract keeps, on lines the commit leaves as they are, is not worked out again: nothing about it changes.
  const q = live && (live.status === "pending" || linesChanged) ? await quote(tx, orgId, draft.lines, contract.currency, readTerms(live.terms), contract.customerId, now) : null;
  if (q && (!q.applicable || q.amountMinor <= 0n)) {
    refuse(["draftId"], `The discount code ${live!.code} applies to none of the draft's lines: remove it from the draft first`, "NO_ENTITLED_LINES");
  }
  // Items replaced with a discount kept always change its lines' work-out (linesChanged), so `q` is there whenever the coupon is.
  const coupon = contract.billingEngine === "stripe_billing" && live && q ? couponOf(orgId, { ...live, amountMinor: q.amountMinor, allocations: q.allocations }, contract.currency) : null;
  const wasOn = rows.filter(onStripe);
  const detach = !live && wasOn.length > 0;
  return {
    newCoupon: coupon !== null && (live!.status === "pending" || q!.amountMinor !== live!.amountMinor),
    stripe: coupon ?? (detach || owed ? "" as const : undefined),
    detach,
    async write(couponId: string | null): Promise<void> {
      const changedAtStripe = couponId !== null || detach;
      for (const r of wasOn) {
        if (changedAtStripe && r.id !== live?.id) await tx.update(t).set({ stripeDetachedAt: now }).where(and(eq(t.orgId, orgId), eq(t.id, r.id)));
      }
      for (const r of removed) await tx.update(t).set({ status: "removed", removedAt: now }).where(and(eq(t.orgId, orgId), eq(t.id, r.id)));
      if (!live || !q) return;
      await tx.update(t).set({
        amountMinor: q.amountMinor, allocations: q.allocations,
        ...(couponId ? { stripeCouponId: couponId } : {}),
        ...(live.status === "pending" ? { status: "active" as const, committedAt: now } : {}),
      }).where(and(eq(t.orgId, orgId), eq(t.id, live.id)));
    },
  };
}

/**
 * A code the commit puts on the contract, judged as it is now and its use taken, under the code's row lock and before Stripe is asked anything: a
 * checkout that took the last use since the draft applied it, a code switched off or expired since, a once-per-customer code the customer used since,
 * is refused here with nothing changed. The use is
 * counted as a checkout counts its own (start.ts), and the commit's transaction gives it back if anything after it fails.
 */
async function takeCodeUse(tx: Tx, orgId: string, row: SubscriptionDiscountRow, lines: readonly Line[], contract: ContractRow, now: Date): Promise<void> {
  const c = cm.discountCodes;
  const [code] = await tx.select().from(c).where(and(eq(c.orgId, orgId), eq(c.id, row.discountCodeId))).for("update");
  if (!code) return refuse(["draftId"], `The discount code ${row.code} no longer exists: remove it from the draft`, "INVALID");
  // The draft keeps the terms and cycle limit the code had at the apply: a code edited since is applied again, so the contract gets what it says now.
  if (code.recurringCycleLimit === null) {
    return refuse(["draftId"], "This discount code has no recurring cycle limit: set recurringCycleLimit (0 for every cycle) to use it on a subscription contract", "INVALID");
  }
  if (code.recurringCycleLimit !== row.recurringCycleLimit || !sameJson(storeTerms(termsOf(code)), row.terms)) {
    return refuse(["draftId"], "This discount code changed since it was applied: remove it from the draft and apply it again", "INVALID");
  }
  const q = await quote(tx, orgId, lines, contract.currency, discountToEngine(code), contract.customerId, now, await usedCodeIds(tx, orgId, contract.customerId));
  if (!q.applicable || q.amountMinor <= 0n) {
    const [message, errorCode] = REASONS[q.reason ?? "DISCOUNT_NO_ENTITLED_LINE_ITEMS"] ?? [`This discount code does not apply to this subscription contract (${q.reason})`, "INVALID"];
    return refuse(["draftId"], message, errorCode);
  }
  await tx.update(c).set({ usedCount: sql`${c.usedCount} + 1`, version: sql`${c.version} + 1` }).where(and(eq(c.orgId, orgId), eq(c.id, code.id)));
}

// ---- renewals ----------------------------------------------------------------------------------------

/** The discount a renewal of this contract is billed with: the one Stripe carries and that has cycles left. Only the read-only MIT preview runs without the contract lock. */
export async function renewalDiscount(tx: Tx, orgId: string, contractId: string, mode: "lock" | "preview" = "lock"): Promise<SubscriptionDiscountRow | null> {
  const t = cm.subscriptionDiscounts;
  const query = tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.contractId, contractId), eq(t.status, "active"), isNull(t.stripeDetachedAt), isNull(t.spentAt)));
  const [row] = await (mode === "lock" ? query.for("update") : query);
  return row ?? null;
}

/** Counts one discounted cycle; at the limit (0: none) the discount is spent and its coupon is owed a removal from Stripe (detachSpentDiscounts). */
export async function countDiscountedCycle(tx: Tx, orgId: string, row: SubscriptionDiscountRow, now: Date): Promise<void> {
  const used = row.usageCount + 1;
  const spent = row.recurringCycleLimit > 0 && used >= row.recurringCycleLimit;
  await tx.update(cm.subscriptionDiscounts).set({ usageCount: used, ...(spent ? { spentAt: now } : {}) })
    .where(and(eq(cm.subscriptionDiscounts.orgId, orgId), eq(cm.subscriptionDiscounts.id, row.id)));
}

/**
 * Takes the coupon of each spent discount of a subscription off Stripe, after the event that spent it has committed. Under the contract's lock (a
 * commit cannot put another discount on in between), keyed by the discount, so a redelivery, a replay or a second process asks Stripe once. A failure
 * throws: the webhook answers 500, Stripe sends the event again, and this runs again (the event itself is already processed).
 */
export async function detachSpentDiscounts(db: Db, stripe: StripePort, orgId: string, subscriptionId: string | null, now = new Date()): Promise<void> {
  if (!subscriptionId) return;
  const t = cm.subscriptionDiscounts;
  const k = cm.subscriptionContracts;
  const due = await withTx(db, (tx) => tx.select({ id: t.id, contractId: t.contractId }).from(t)
    .innerJoin(k, and(eq(k.orgId, t.orgId), eq(k.id, t.contractId)))
    .where(and(eq(t.orgId, orgId), eq(k.billingEngine, "stripe_billing"), eq(k.stripeSubscriptionId, subscriptionId), eq(t.status, "active"), isNotNull(t.spentAt), isNull(t.stripeDetachedAt))), { orgId });
  for (const { id, contractId } of due) {
    await withTx(db, async (tx) => {
      await tx.select({ id: k.id }).from(k).where(and(eq(k.orgId, orgId), eq(k.id, contractId))).for("update");
      const [row] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, id))).for("update");
      if (!row || row.status !== "active" || !row.spentAt || row.stripeDetachedAt) return;
      await stripe.updateSubscription(subscriptionId, { discounts: "" }, `subscription-discount-${id}-detach`, STRIPE_CLIENT_CALL);
      await tx.update(t).set({ stripeDetachedAt: now }).where(and(eq(t.orgId, orgId), eq(t.id, id)));
    }, { orgId });
  }
}
