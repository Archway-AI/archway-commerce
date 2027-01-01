// Gives back what an open checkout holds: its stock, its discount uses, and the cart. Every caller that ends a
// checkout without an order goes through here: the `expired` webhook, the sweeper, a new attempt on the same
// cart, and a failed Stripe call. The open -> expired UPDATE is the guard, so a second call changes nothing.
import { and, eq, inArray, sql } from "drizzle-orm";
import { prepared } from "../db/prepared.ts";
import { routeColumns } from "../payments/events.ts";
import { countCodeUse } from "../cart/store.ts";
import { finishTender } from "../giftcards/tender.ts";
import { finishStoreCreditTender } from "../customer/store-credit-tender.ts";
import type { Tx } from "../db/client.ts";
import { notifyBackInStock } from "../inventory/waitlist-notify.ts";
import { agentPaymentAttempts, carts, checkouts, inventoryLevels, inventoryReservations, providerOperations, paymentSnapshots } from "../db/schema.ts";
import type { AgentPaymentStatus } from "../db/schema.ts";
import { ENDABLE_ATTEMPT_STATUSES, LIVE_ATTEMPT_STATUSES } from "./attempts.ts";

export type CheckoutRoute = Pick<typeof checkouts.$inferSelect, "paymentProvider" | "providerAccountId" | "merchantAccountId">;

// Legacy shops can still have old writers clearing/replacing stripe_session_id during expansion.
export const checkoutSession = {
  paymentProvider: checkouts.paymentProvider, providerAccountId: checkouts.providerAccountId, merchantAccountId: checkouts.merchantAccountId,
  stripeSessionId: sql<string | null>`case when ${checkouts.paymentProvider} is null then ${checkouts.stripeSessionId}
    else coalesce(${checkouts.providerSessionId}, ${checkouts.stripeSessionId}) end`,
};

export function sameRoute(a: CheckoutRoute, b: CheckoutRoute): boolean {
  return a.paymentProvider === b.paymentProvider && a.providerAccountId === b.providerAccountId && a.merchantAccountId === b.merchantAccountId;
}

// Older direct attempts inherit their checkout's route. A partial or conflicting binding is never valid.
export function attemptMatchesCheckout(attempt: CheckoutRoute, checkout: CheckoutRoute): boolean {
  return (!attempt.paymentProvider && !attempt.providerAccountId && !attempt.merchantAccountId) || sameRoute(attempt, checkout);
}

// Global lock order (src/customer/holders.ts): lock any store-credit customer row FOR UPDATE before
// locking the cart and checkout rows so finishStoreCreditTender never acquires customers while holding
// carts, checkouts, discount codes, or inventory levels. Materializing `cust` and cross-joining its
// count forces PG18 to execute the inner customer LockRows strictly before the outer cart LockRows,
// without adding an extra SQL round trip to non-store-credit releases.
const lockReleaseCart = prepared<[orgId: string, checkoutId: string], { id: string }>("lock_release_cart", sql`
  with chk as materialized (
    select co.org_id, co.cart_id, co.store_credit_customer_id
    from base.cm__checkouts co
    where co.org_id = $1 and co.id = $2
  ),
  ids as materialized (
    select id from (
      select chk.store_credit_customer_id as id from chk where chk.store_credit_customer_id is not null
      union
      select ca.verified_customer_id as id
      from chk
      join base.cm__carts ca on ca.org_id = chk.org_id and ca.id = chk.cart_id
      where ca.use_store_credit and ca.verified_customer_id is not null
      union
      select h.customer_id as id
      from base.cm__store_credit_holds h
      where h.org_id = $1 and h.checkout_id = $2 and h.status = 'pending'
    ) u
    order by id
  ),
  cust as materialized (
    select cu.id
    from ids
    join base.cm__customers cu on cu.org_id = $1 and cu.id = ids.id
    order by cu.id
    for update of cu
  )
  select c.id
  from chk
  cross join (select count(*) from cust) _locked
  join base.cm__carts c on c.org_id = chk.org_id and c.id = chk.cart_id
  for update of c`);

/**
 * Returns true when this call ended the checkout, false when it was no longer open.
 *
 * `expect` is for a caller that decided to release on the strength of an earlier read: the checkout is ended only while its Stripe session
 * is still the one that caller saw (`null` for none). A request that stored a session in between wins, and the caller reads again.
 *
 * Stock is never given back while a payment can still succeed: a direct checkout whose payment attempt is not final (db/0705) is not released,
 * and this returns false, whoever asks (sweeper, expiry webhook, a new attempt, a cancellation). The caller that learned the attempt's outcome
 * passes it as `finalAttempt` and it is written in the same transaction, under the same cart lock. `finalAttempt` ends an attempt only while its outcome
 * is unknown (`pending`, `unknown`): one recorded as `succeeded` has taken money, no decline, cancel or abandon may overwrite it, and the release then
 * returns false and keeps the stock.
 *
 * An Adyen checkout whose authorisation is recorded (provider_payment_id) holds its stock until Adyen ends that authorisation: only the verified
 * CANCELLATION of that PSP reference passes it as `terminalPaymentId` and releases; CAPTURE places the order. Nobody else may release it.
 *
 * Lock order is any store-credit customer row (FOR UPDATE), then the cart row, then the checkout row, matching src/customer/holders.ts and `prepare` in start.ts; the opposite order deadlocks with them.
 */
export async function releaseCheckout(tx: Tx, orgId: string, checkoutId: string, expect?: { stripeSessionId: string | null; route?: CheckoutRoute; paypalRefused?: boolean }, finalAttempt?: Extract<AgentPaymentStatus, "declined" | "canceled" | "abandoned">, terminalPaymentId?: string): Promise<boolean> {
  const [cart] = await lockReleaseCart(tx, orgId, checkoutId);
  if (!cart) return false;
  const [locked] = await tx.select({ ...checkoutSession, version: checkouts.version, providerPaymentId: checkouts.providerPaymentId }).from(checkouts)
    .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId), eq(checkouts.status, "open"))).for("update");
  if (!locked || (expect && locked.stripeSessionId !== expect.stripeSessionId) || (expect?.route && !sameRoute(locked, expect.route))) return false;
  // Claiming revision 1 precedes the Orders API write. Keep the hold through an uncertain outcome,
  // including when the shopper reloads while PayPal is still capturing or authorizing.
  if (locked.paymentProvider === "paypal" && (locked.version > 1 || locked.providerPaymentId)) {
    if (locked.providerPaymentId ? terminalPaymentId !== locked.providerPaymentId : !expect?.paypalRefused) return false;
  }
  // A Commerce session cannot be charged after closure. The sale takes the checkout lock before
  // marking sent, so any sent or uncertain write must keep the hold, including during a reload.
  const hosted = locked.paymentProvider === "nmi" || locked.paymentProvider === "authorizenet";
  if (locked.paymentProvider && (hosted || locked.paymentProvider === "braintree")) {
    const [active] = await tx.select({ id: paymentSnapshots.id }).from(providerOperations)
      .innerJoin(paymentSnapshots, and(eq(paymentSnapshots.orgId, providerOperations.orgId),
        sql`${paymentSnapshots.id} = left(${providerOperations.requestDigest},32)::uuid`))
      .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.paymentProvider, locked.paymentProvider),
        eq(providerOperations.providerAccountId, locked.providerAccountId!), eq(providerOperations.merchantAccountId, locked.merchantAccountId!),
        eq(providerOperations.operation, "confirm"), inArray(providerOperations.state, ["sent", "unknown", "confirmed"]),
        hosted && terminalPaymentId && terminalPaymentId === locked.providerPaymentId
          ? sql`${providerOperations.remoteId} is distinct from ${terminalPaymentId}` : undefined,
        sql`${paymentSnapshots.money}->>'checkoutId' = ${checkoutId}`)).limit(1);
    if (active) return false;
  }
  if (locked.paymentProvider === "adyen" && locked.providerPaymentId && locked.providerPaymentId !== terminalPaymentId) return false;
  if (finalAttempt) {
    const [attempt] = await tx.select({
      paymentProvider: agentPaymentAttempts.paymentProvider, providerAccountId: agentPaymentAttempts.providerAccountId,
      merchantAccountId: agentPaymentAttempts.merchantAccountId,
    }).from(agentPaymentAttempts).where(and(eq(agentPaymentAttempts.orgId, orgId), eq(agentPaymentAttempts.checkoutId, checkoutId))).for("update");
    if (!attempt || !attemptMatchesCheckout(attempt, locked)) return false;
    await tx.update(agentPaymentAttempts).set({ ...routeColumns(locked), status: finalAttempt, settlementContext: null, updatedAt: new Date() })
      .where(and(eq(agentPaymentAttempts.orgId, orgId), eq(agentPaymentAttempts.checkoutId, checkoutId), inArray(agentPaymentAttempts.status, [...ENDABLE_ATTEMPT_STATUSES])));
  }
  const [live] = await tx.select({ id: agentPaymentAttempts.id }).from(agentPaymentAttempts)
    .where(and(eq(agentPaymentAttempts.orgId, orgId), eq(agentPaymentAttempts.checkoutId, checkoutId), inArray(agentPaymentAttempts.status, [...LIVE_ATTEMPT_STATUSES])));
  if (live) return false;
  const [checkout] = await tx.update(checkouts)
    .set({ status: "expired", version: sql`${checkouts.version} + 1` })
    .where(and(
      eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId), eq(checkouts.status, "open"),
    ))
    .returning({ cartId: checkouts.cartId, discountCodes: checkouts.discountCodes, storeCreditMinor: checkouts.storeCreditMinor });
  if (!checkout) return false;

  // As in start and payment, take codes before levels, even when giving uses back.
  for (const code of [...checkout.discountCodes].sort()) await countCodeUse(tx, orgId, code, -1, checkoutId);

  const held = await tx.update(inventoryReservations)
    .set({ status: "released" })
    .where(and(eq(inventoryReservations.orgId, orgId), eq(inventoryReservations.checkoutId, checkoutId), eq(inventoryReservations.status, "active")))
    .returning({ variantId: inventoryReservations.variantId, locationId: inventoryReservations.locationId, quantity: inventoryReservations.quantity });
  // Same order everywhere (variant, then location) so two releases and a reservation cannot deadlock.
  held.sort((a, b) => a.variantId.localeCompare(b.variantId) || a.locationId.localeCompare(b.locationId));
  for (const { variantId, locationId, quantity } of held) {
    await tx.update(inventoryLevels)
      .set({ reserved: sql`${inventoryLevels.reserved} - ${quantity}`, version: sql`${inventoryLevels.version} + 1` })
      .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, locationId)));
  }
  // Released units may put a sold-out variant back on sale: emit `variants/in_stock` and wake its waitlist, after every level row is locked and final.
  await notifyBackInStock(tx, orgId, held.map((h) => ({ variantId: h.variantId, locationId: h.locationId, delta: h.quantity })));

  await finishTender(tx, orgId, checkoutId);
  if (checkout.storeCreditMinor > 0n) await finishStoreCreditTender(tx, orgId, checkoutId);
  await tx.update(carts)
    .set({ status: "open", version: sql`${carts.version} + 1` })
    .where(and(eq(carts.orgId, orgId), eq(carts.id, checkout.cartId), eq(carts.status, "checking_out")));
  return true;
}
