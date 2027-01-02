// A cart that totals zero (a free product, or a code that covers everything) is placed here, with no Stripe session. Stripe's docs do not define a
// payment-mode Checkout Session with a total of 0, and Shopify completes a free order with no payment step. So the order is made the way a paid
// session makes it (ensureOrder: stock committed, discount uses kept, cart completed, `orders/create` and `orders/paid` queued), from a session-shaped
// record of our own. Its id, `free_<checkout id>`, stands in for the Stripe session id the thank-you page and the order are keyed by.
import { and, eq } from "drizzle-orm";
import { shopServerTimingEnabled } from "../ops/server-timing.ts";
import { recordOrderCommit } from "./order-timing.ts";
import { withTx } from "../db/client.ts";
import { lockFailure } from "../customer/holders.ts";
import { safeEqual, seal, sha256, unseal } from "../customer/crypto.ts";
import type { Db, Tx } from "../db/client.ts";
import { checkouts } from "../db/schema.ts";
import type { DeliveryAddress } from "../db/schema.ts";
import { ensureOrder, lockCartOf, lockCheckoutCustomers } from "./orders.ts";
import type { SessionLike } from "./orders.ts";
import { releaseCheckout } from "./release.ts";
import { CheckoutRefused } from "./start.ts";
import type { Created } from "./start.ts";
import { logger } from "../ops/log.ts";
import { preallocateCheckoutOrderCounters, withPreallocatedOrder } from "../db/shop-counters.ts";
import { minorAsNumber, subtractMinor, sumMinor } from "../money/money.ts";
import { parseStoredTipSelection, type TipSelection } from "./tip.ts";

export const freeSessionId = (checkoutId: string) => `free_${checkoutId}`;
export const isFreeSession = (sessionId: string) => sessionId.startsWith("free_");

const ZERO_DUE_CONFIRM_TTL_MS = 30 * 60_000;
const ZERO_DUE_CONFIRM_LABEL = "zero-due-confirm/v1";
const HEX64 = /^[a-f0-9]{64}$/;

export type ZeroDueGiftCardTender = {
  id: string;
  applicationKey: string;
  lastCharacters?: string;
  amountMinor: bigint;
};

export type ZeroDueTenderPlan = {
  giftCardMinor: bigint;
  storeCreditMinor: bigint;
  giftCardTenders: ZeroDueGiftCardTender[];
  remainingMinor: bigint;
};

export type ZeroDueTerms = {
  orgId: string;
  cartId: string;
  cartToken: string;
  cartVersion: number;
  currency: string;
  subtotalMinor: bigint;
  discountMinor: bigint;
  shippingMinor: bigint;
  taxMinor: bigint;
  tipMinor: bigint;
  tip?: TipSelection;
  totalMinor: bigint;
  shipping: boolean;
  shippingOptionIds: string[];
  deliveryAddressDigest: string | null;
  buyerEmail: string;
  giftCardTenders: { applicationKey: string; amountMinor: string }[];
  useStoreCredit: boolean;
  storeCreditMinor: bigint;
  linesDigest: string;
};

export type ZeroDueConfirmClaims = {
  v: 1;
  orgId: string;
  cartId: string;
  cartToken: string;
  cartVersion: number;
  digest: string;
  idemKey: string;
  tip?: TipSelection;
  exp: number;
};

export function hasFreeOrderDetails(c: {
  buyerEmail: string | null;
  shipping: boolean;
  deliveryAddress?: { address1?: string | null; city?: string | null } | null;
}): boolean {
  return Boolean(c.buyerEmail && (!c.shipping || (c.deliveryAddress?.address1 && c.deliveryAddress.city)));
}

/** Pure tender allocation for a checkout total against available gift cards and store credit. */
export function planZeroDueTenders(c: Pick<
  Created,
  "totalMinor" | "giftCardLinesMinor" | "giftCards" | "useStoreCredit" | "storeCreditCustomerId" | "storeCreditAvailableMinor"
>): ZeroDueTenderPlan {
  if (c.totalMinor === 0n) {
    return { giftCardMinor: 0n, storeCreditMinor: 0n, giftCardTenders: [], remainingMinor: 0n };
  }
  const cardsMayPay = subtractMinor(c.totalMinor, c.giftCardLinesMinor ?? 0n);
  let remaining = cardsMayPay;
  const giftCardTenders: ZeroDueGiftCardTender[] = [];
  for (const card of c.giftCards ?? []) {
    const amountMinor = card.balanceMinor < remaining ? card.balanceMinor : remaining;
    remaining = subtractMinor(remaining, amountMinor);
    if (amountMinor > 0n) {
      giftCardTenders.push({
        id: card.id,
        applicationKey: card.applicationKey,
        ...(card.lastCharacters ? { lastCharacters: card.lastCharacters } : {}),
        amountMinor,
      });
    }
  }
  const giftCardMinor = subtractMinor(cardsMayPay, remaining);
  const creditCap = c.useStoreCredit && c.storeCreditCustomerId ? (c.storeCreditAvailableMinor ?? 0n) : 0n;
  const storeCreditMinor = creditCap < remaining ? creditCap : remaining;
  const remainingMinor = subtractMinor(c.totalMinor, sumMinor([giftCardMinor, storeCreditMinor]));
  return { giftCardMinor, storeCreditMinor, giftCardTenders, remainingMinor };
}

const normText = (v: string | null | undefined) => (v ?? "").trim();

function deliveryAddressDigest(address: DeliveryAddress | null | undefined): string | null {
  if (!address) return null;
  return sha256(JSON.stringify([
    normText(address.firstName),
    normText(address.lastName),
    normText(address.company),
    normText(address.address1),
    normText(address.address2),
    normText(address.city),
    normText(address.provinceCode),
    normText(address.zip),
    normText(address.countryCode).toUpperCase(),
    normText(address.phone),
  ]));
}

function shippingOptionIdsOf(c: Pick<Created, "shipping" | "offer">): string[] {
  if (!c.shipping || !c.offer) return [];
  const ids: string[] = [];
  if (c.offer.options[0]?.id) ids.push(c.offer.options[0].id);
  if (c.offer.shipments?.length) {
    const perShipment = c.offer.shipments
      .map((s) => `${s.groupKey}:${s.selectedRateId}`)
      .sort();
    ids.push(...perShipment);
  }
  return ids;
}

function linesDigestOf(lines: Created["lines"]): string {
  const canonical = [...lines]
    .sort((a, b) => (a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0))
    .map((l) => [l.lineId, l.variantId, l.quantity, l.unitMinor, l.discountMinor, l.taxMinor ?? "0"]);
  return sha256(JSON.stringify(canonical));
}

export function zeroDueTermsOf(c: Created, cartToken: string, cartVersion: number): ZeroDueTerms {
  const plan = c.giftCardTenders
    ? {
      giftCardTenders: c.giftCardTenders,
      storeCreditMinor: c.storeCreditMinor ?? 0n,
    }
    : planZeroDueTenders(c);
  return {
    orgId: c.orgId,
    cartId: c.cartId,
    cartToken,
    cartVersion,
    currency: c.currency,
    subtotalMinor: c.subtotalMinor,
    discountMinor: c.discountMinor,
    shippingMinor: c.shippingMinor,
    taxMinor: c.taxMinor ?? 0n,
    tipMinor: c.tipMinor ?? 0n,
    ...(c.tipSelection ? { tip: c.tipSelection } : {}),
    totalMinor: c.totalMinor,
    shipping: c.shipping,
    shippingOptionIds: shippingOptionIdsOf(c),
    deliveryAddressDigest: c.shipping ? deliveryAddressDigest(c.deliveryAddress) : null,
    buyerEmail: (c.buyerEmail ?? "").trim().toLowerCase(),
    giftCardTenders: plan.giftCardTenders.map((t) => ({
      applicationKey: t.applicationKey,
      amountMinor: t.amountMinor.toString(),
    })),
    useStoreCredit: Boolean(c.useStoreCredit),
    storeCreditMinor: c.storeCreditMinor ?? plan.storeCreditMinor,
    linesDigest: linesDigestOf(c.lines),
  };
}

export function zeroDueTermsDigest(terms: ZeroDueTerms): string {
  return sha256(JSON.stringify({
    orgId: terms.orgId,
    cartId: terms.cartId,
    cartToken: terms.cartToken,
    cartVersion: terms.cartVersion,
    currency: terms.currency,
    subtotalMinor: terms.subtotalMinor.toString(),
    discountMinor: terms.discountMinor.toString(),
    shippingMinor: terms.shippingMinor.toString(),
    taxMinor: terms.taxMinor.toString(),
    tipMinor: terms.tipMinor.toString(),
    ...(terms.tip ? { tip: terms.tip } : {}),
    totalMinor: terms.totalMinor.toString(),
    shipping: terms.shipping,
    shippingOptionIds: terms.shippingOptionIds,
    deliveryAddressDigest: terms.deliveryAddressDigest,
    buyerEmail: terms.buyerEmail,
    giftCardTenders: terms.giftCardTenders,
    useStoreCredit: terms.useStoreCredit,
    storeCreditMinor: terms.storeCreditMinor.toString(),
    linesDigest: terms.linesDigest,
  }));
}

/** Deterministic 64-hex confirmation handle / idempotency key derived from cart + cartVersion + commercial terms digest. */
function zeroDueCheckoutHandle(terms: ZeroDueTerms, digest = zeroDueTermsDigest(terms)): string {
  return sha256(`zero-due-confirm:${terms.orgId}:${terms.cartId}:${terms.cartVersion}:${digest}`);
}

export function signZeroDueConfirmToken(secret: string, terms: ZeroDueTerms, now = Date.now()): string {
  const digest = zeroDueTermsDigest(terms);
  const idemKey = zeroDueCheckoutHandle(terms, digest);
  return seal(secret, ZERO_DUE_CONFIRM_LABEL, {
    v: 1,
    orgId: terms.orgId,
    cartId: terms.cartId,
    cartToken: terms.cartToken,
    cartVersion: terms.cartVersion,
    digest,
    idemKey,
    ...(terms.tip ? { tip: terms.tip } : {}),
  }, ZERO_DUE_CONFIRM_TTL_MS, now);
}

export function verifyZeroDueConfirmToken(secret: string, token: unknown, now = Date.now()): ZeroDueConfirmClaims | null {
  const payload = unseal(secret, ZERO_DUE_CONFIRM_LABEL, token, now);
  if (!payload) return null;
  if (
    payload.v !== 1 ||
    typeof payload.orgId !== "string" || !payload.orgId ||
    typeof payload.cartId !== "string" || !payload.cartId ||
    typeof payload.cartToken !== "string" || !payload.cartToken ||
    typeof payload.cartVersion !== "number" || !Number.isSafeInteger(payload.cartVersion) || payload.cartVersion < 0 ||
    typeof payload.digest !== "string" || !HEX64.test(payload.digest) ||
    typeof payload.idemKey !== "string" || !HEX64.test(payload.idemKey) ||
    typeof payload.exp !== "number"
  ) {
    return null;
  }
  const expectedIdemKey = sha256(`zero-due-confirm:${payload.orgId}:${payload.cartId}:${payload.cartVersion}:${payload.digest}`);
  if (!safeEqual(payload.idemKey, expectedIdemKey)) return null;
  const tip = parseStoredTipSelection(payload.tip);
  if (tip === null) return null;
  return {
    v: 1,
    orgId: payload.orgId,
    cartId: payload.cartId,
    cartToken: payload.cartToken,
    cartVersion: payload.cartVersion,
    digest: payload.digest,
    idemKey: payload.idemKey,
    ...(tip ? { tip } : {}),
    exp: payload.exp,
  };
}

/** What a free order needs that Stripe's page would have collected. Throws CheckoutRefused (before anything is held) when the cart lacks it. */
export function requireFreeOrderDetails(c: { buyerEmail: string | null; shipping: boolean; deliveryAddress?: { address1?: string | null; city?: string | null } | null }): void {
  if (!c.buyerEmail) throw new CheckoutRefused("unavailable", "There is nothing to pay for this order. Add your email to the cart to place it.");
  if (c.shipping && !(c.deliveryAddress?.address1 && c.deliveryAddress.city)) {
    throw new CheckoutRefused("unavailable", "There is nothing to pay for this order. Add your delivery address to the cart to place it.");
  }
}

/** Storefront completion reserves stock and records the attempt in this same transaction. */
export async function placeFreeOrderInTx(tx: Tx, c: Created) {
  const sessionId = freeSessionId(c.checkoutId);
  const address = c.shipping ? c.deliveryAddress ?? null : null;
  const name = address ? [address.firstName, address.lastName].filter(Boolean).join(" ") || null : null;
  const chosen = c.shipping ? c.offer?.options[0] : undefined;
  const session: SessionLike = {
    id: sessionId, payment_status: "no_payment_required", amount_total: 0, currency: c.currency.toLowerCase(), payment_intent: null, client_reference_id: c.checkoutId,
    customer_email: c.buyerEmail, customer_details: { email: c.buyerEmail, name, phone: null, address: null } as never,
    ...(chosen ? {
      shipping_options: [{ shipping_rate: chosen.id }],
      shipping_cost: { amount_subtotal: minorAsNumber(c.shippingMinor), amount_total: minorAsNumber(c.shippingMinor), shipping_rate: chosen.id },
    } : {}),
    metadata: { org_id: c.orgId, checkout_id: c.checkoutId },
  };
  // Lock customers (FOR UPDATE for store credit, FOR KEY SHARE otherwise) then cart before checkouts (src/customer/holders.ts).
  await lockCheckoutCustomers(tx, c.orgId, c.checkoutId, c.buyerEmail);
  await lockCartOf(tx, c.orgId, c.checkoutId);
  // The address goes where a paid session's would: ensureOrder reads a checkout's own delivery address when it priced shipping.
  await tx.update(checkouts).set({ stripeSessionId: sessionId, giftDeliveryAddress: address }).where(and(eq(checkouts.orgId, c.orgId), eq(checkouts.id, c.checkoutId), eq(checkouts.status, "open")));
  const made = await ensureOrder(tx, { orgId: c.orgId, eventId: sessionId, now: new Date() }, session, { livemode: false });
  if (!made) throw new Error("the free checkout did not make an order");
  return made;
}

export async function placeFreeOrder(db: Db, c: Created): Promise<{ kind: "paid"; sessionId: string; free: true; orgId: string; successUrl?: string | null; commitMs?: number }> {
  const sessionId = freeSessionId(c.checkoutId);
  const txStart = shopServerTimingEnabled(c.orgId) ? performance.now() : undefined;
  let made;
  try {
    // Its numbers before the transaction opens (src/db/shop-counters.ts): the order's transaction then holds no counter lock.
    const counters = await preallocateCheckoutOrderCounters(db, c.orgId, c.checkoutId);
    made = await withPreallocatedOrder(counters, () => withTx(db, tx => placeFreeOrderInTx(tx, c)));
  } catch (error) {
    await withTx(db, (tx) => releaseCheckout(tx, c.orgId, c.checkoutId)).catch((e) => logger.error("checkout.free_release_failed", e, { checkoutId: c.checkoutId }));
    // A row this order needs is held by another request (an erasure of the buyer) and the wait ran out, or the two deadlocked: nothing was written. The shopper tries again (as start.ts's mapRefusal does).
    if (lockFailure(error)) throw new CheckoutRefused("in_progress", "This cart is being changed by another request. Please try again.");
    throw error;
  }
  const success = c.successUrl ? { successUrl: c.successUrl } : {};
  if (txStart !== undefined && made.created) {
    const commitMs = await recordOrderCommit(db, c.orgId, made.order.id, performance.now() - txStart);
    return { kind: "paid", sessionId, free: true, orgId: c.orgId, ...success, commitMs };
  }
  return { kind: "paid", sessionId, free: true, orgId: c.orgId, ...success };
}
