// Toggling store credit on a checkout reloads checkout so the session is repriced with or without store credit.
// Only a verified signed-in customer session bound to the cart can apply store credit; guest emails never reach store credit.
import { createHash } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { availableStoreCreditMinor } from "../customer/store-credit-tender.ts";
import { withTx, type Db } from "../db/client.ts";
import { carts, checkouts, customerTokens, customers } from "../db/schema.ts";
import type { CheckoutDeps } from "./config.ts";
import { checkoutSession } from "./release.ts";

export type StoreCreditToggle = {
  token: string;
  key: string;
  sessionId: string;
  apply: boolean;
  hostOrgId?: string;
};

export type StoreCreditOutcome =
  | { kind: "throttled"; seconds: number }
  | { kind: "changed"; useStoreCredit: boolean }
  | { kind: "refused"; message: string }
  | { kind: "not_found" };

export async function changeCheckoutStoreCredit(
  db: Db,
  deps: Pick<CheckoutDeps, "paymentsShop">,
  input: StoreCreditToggle,
  retryAfter: (orgId: string) => Promise<number>,
  now = new Date(),
): Promise<StoreCreditOutcome> {
  const keySha256 = createHash("sha256").update(input.key).digest("hex");
  const found = await db
    .select({
      orgId: carts.orgId,
      cartId: carts.id,
      currency: carts.currency,
      verifiedCustomerId: carts.verifiedCustomerId,
      verifiedSessionId: carts.verifiedSessionId,
      sessionId: checkoutSession.stripeSessionId,
    })
    .from(carts)
    .innerJoin(checkouts, and(eq(checkouts.orgId, carts.orgId), eq(checkouts.cartId, carts.id), eq(checkouts.status, "open")))
    .where(and(
      eq(carts.token, input.token),
      eq(carts.keySha256, keySha256),
      deps.paymentsShop ? eq(carts.orgId, deps.paymentsShop) : undefined,
      input.hostOrgId ? eq(carts.orgId, input.hostOrgId) : undefined,
    ))
    .limit(2);
  const cart = found.length === 1 ? found[0] : undefined;
  if (!cart || !cart.sessionId || cart.sessionId !== input.sessionId) return { kind: "not_found" };

  const seconds = await retryAfter(cart.orgId);
  if (seconds) return { kind: "throttled", seconds };

  if (input.apply) {
    if (!cart.verifiedCustomerId || !cart.verifiedSessionId) {
      return { kind: "refused", message: "Sign in to your account to apply store credit." };
    }
    const [token] = await db
      .select({ id: customerTokens.id })
      .from(customerTokens)
      .innerJoin(customers, and(eq(customers.orgId, customerTokens.orgId), eq(customers.id, customerTokens.customerId), isNull(customers.redactedAt)))
      .where(and(
        eq(customerTokens.orgId, cart.orgId),
        eq(customerTokens.sessionId, cart.verifiedSessionId),
        eq(customerTokens.customerId, cart.verifiedCustomerId),
        isNull(customerTokens.revokedAt),
        gt(customerTokens.refreshExpiresAt, now),
      ))
      .limit(1);
    if (!token) {
      return { kind: "refused", message: "Your sign-in session expired. Sign in again to apply store credit." };
    }
    const available = await availableStoreCreditMinor(db, cart.orgId, cart.verifiedCustomerId, cart.currency, now);
    if (available <= 0n) {
      return { kind: "refused", message: "You do not have store credit available in this currency." };
    }
  }

  await withTx(db, async (tx) => {
    await tx
      .update(carts)
      .set({ useStoreCredit: input.apply, version: sql`${carts.version} + 1`, updatedAt: now })
      .where(and(eq(carts.orgId, cart.orgId), eq(carts.id, cart.cartId)));
  }, { orgId: cart.orgId });

  return { kind: "changed", useStoreCredit: input.apply };
}
