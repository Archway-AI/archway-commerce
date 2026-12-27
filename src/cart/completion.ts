import { createHash, createHmac } from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import { pgError } from "../checkout/db-errors.ts";
import { freeSessionId, placeFreeOrderInTx } from "../checkout/free.ts";
import { checkoutLink, thanksLink } from "../checkout/origin.ts";
import { CheckoutRefused, prepareStorefrontFree, previewCart } from "../checkout/start.ts";
import { recordFunctionRuns, type PendingFunctionRun } from "../functions/apply.ts";
import type { Ctx } from "../context.ts";
import { STATUS_LINK_TTL_MS } from "../customer/crypto.ts";
import { lockFailure, lockHolders } from "../customer/holders.ts";
import { type Tx, withTx } from "../db/client.ts";
import { carts, checkouts, customers, orders } from "../db/schema.ts";
import { gid, iso } from "../format.ts";
import { isEmailShape } from "../inventory/waitlist.ts";
import { checkoutOriginOrThrow } from "../ops/deployment.ts";
import { servesShop } from "../ops/payments-shop.ts";
import { parseCartId, readCart } from "./cart.ts";
import { type CartRow, loadCart } from "./store.ts";

type Credentials = NonNullable<ReturnType<typeof parseCartId>>;
type Issue = {
  code: "VALIDATION_CUSTOM" | "BUYER_IDENTITY_EMAIL_REQUIRED" | "BUYER_IDENTITY_EMAIL_IS_INVALID" | "PAYMENTS_METHOD_REQUIRED" |
    "REDIRECT_TO_CHECKOUT_REQUIRED" | "MERCHANDISE_OUT_OF_STOCK" | "MERCHANDISE_NOT_APPLICABLE" | "ERROR";
  message: string;
};

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const missing = { result: null, userErrors: [{ code: "INVALID", field: ["cartId"], message: "The specified cart does not exist." }] };

function origin(ctx: Ctx) {
  if (!ctx.completion || !servesShop(ctx.completion.paymentsShop, ctx.orgId)) return null;
  return checkoutOriginOrThrow({ checkoutUrl: ctx.completion.checkoutOrigin });
}

function issue(cart: CartRow): Issue | undefined {
  if (cart.status !== "open") return { code: "ERROR", message: "This cart is already being checked out." };
  if (!cart.buyerEmail) return { code: "BUYER_IDENTITY_EMAIL_REQUIRED", message: "Enter your email address." };
  if (!isEmailShape(cart.buyerEmail)) return { code: "BUYER_IDENTITY_EMAIL_IS_INVALID", message: "Enter a valid email address." };
  if (cart.freePaymentVersion !== cart.version || !cart.billingAddress) {
    return { code: "PAYMENTS_METHOD_REQUIRED", message: "Confirm payment for the current cart or continue in checkout." };
  }
}

function refusals(error: unknown): Issue[] {
  if (lockFailure(error) || pgError(error)?.code === "57014") return [{ code: "ERROR", message: "The cart is busy. Try again shortly." }];
  if (!(error instanceof CheckoutRefused)) throw error;
  if (error.validationErrors?.length) return error.validationErrors.map(({ message }) => ({ code: "VALIDATION_CUSTOM", message }));
  const code = error.reason === "out_of_stock" ? "MERCHANDISE_OUT_OF_STOCK"
    : error.reason === "empty_cart" ? "MERCHANDISE_NOT_APPLICABLE"
    : error.reason === "payments_unavailable" || error.reason === "login_required" ? "REDIRECT_TO_CHECKOUT_REQUIRED"
    : "ERROR";
  return [{ code, message: error.message }];
}

async function lockedCart(tx: Tx, orgId: string, { token, key }: Credentials) {
  const hash = digest(key);
  const before = await loadCart(tx, orgId, token, hash, false);
  if (!before) return;
  // Lock the buyer before the cart, as in ensureOrder. Never take a second buyer out of order.
  await lockHolders(tx, orgId, { ids: [before.verifiedCustomerId], emails: [before.buyerEmail] });
  const cart = await loadCart(tx, orgId, token, hash, true);
  if (!cart || (cart.expiresAt && cart.expiresAt <= new Date())) return;
  if (cart.buyerEmail !== before.buyerEmail || cart.verifiedCustomerId !== before.verifiedCustomerId) {
    throw new CheckoutRefused("in_progress", "The buyer changed. Review the cart.");
  }
  return cart;
}

export async function prepareCompletion(ctx: Ctx, cartId: string) {
  if (!origin(ctx)) return missing;
  const snapshot = await readCart(ctx, cartId);
  if (!snapshot) return missing;
  const { cart, credentials } = snapshot;
  const problem = issue(cart);
  let errors = problem ? [problem] : [];
  if (!problem) {
    const pendingRuns: PendingFunctionRun[] = [];
    try {
      // Exercise the same reservation rules without leaving an open checkout, using a code or holding stock.
      await previewCart(ctx.db, ctx.orgId, async tx => {
        const locked = await lockedCart(tx, ctx.orgId, credentials);
        if (!locked || locked.version !== cart.version || issue(locked)) throw new CheckoutRefused("in_progress", "Review the cart.");
        await prepareStorefrontFree(tx, ctx, credentials.token, credentials.key, locked.currency, pendingRuns, "CHECKOUT_INTERACTION");
      });
    } catch (error) {
      errors = refusals(error);
    } finally {
      await recordFunctionRuns(ctx.db, pendingRuns, { metadataOnly: true });
    }
  }
  const result = errors.length ? { __typename: "CartStatusNotReady", cart: snapshot, errors }
    : { __typename: "CartStatusReady", cart: snapshot };
  return { result, userErrors: [] };
}

export async function submitCompletion(ctx: Ctx, cartId: string, attemptToken: string) {
  const credentials = parseCartId(cartId);
  const base = origin(ctx);
  if (!credentials || !base) return missing;
  if (!attemptToken.trim() || !attemptToken.isWellFormed() || attemptToken.length > 255) {
    return { result: null, userErrors: [{ code: "INVALID", field: ["attemptToken"], message: "Enter an attempt token of 1 to 255 characters." }] };
  }
  const { token, key } = credentials;
  // A caller-chosen retry token is not a receipt key. The same cart owner can recover the capability on retry.
  const attemptId = createHmac("sha256", key).update(JSON.stringify(["completion", ctx.orgId, token, attemptToken])).digest("hex");
  const hash = digest(attemptId);
  const failed = (errors: Issue[]) => ({
    result: { __typename: "SubmitFailed", checkoutUrl: checkoutLink(base, token, key), errors }, userErrors: [],
  });
  const pendingRuns: PendingFunctionRun[] = [];
  try {
    return await withTx(ctx.db, async tx => {
      const cart = await lockedCart(tx, ctx.orgId, credentials);
      if (!cart) return missing;
      if (cart.status === "completed") {
        return cart.completionAttemptSha256 === hash ? { result: { __typename: "SubmitAlreadyAccepted", attemptId }, userErrors: [] } : missing;
      }
      const problem = issue(cart);
      if (problem) return failed([problem]);
      const checkout = await prepareStorefrontFree(tx, ctx, token, key, cart.currency, pendingRuns, "CHECKOUT_COMPLETION");
      await placeFreeOrderInTx(tx, checkout);
      await tx.update(carts).set({ completionAttemptSha256: hash }).where(and(eq(carts.orgId, ctx.orgId), eq(carts.id, cart.id)));
      return { result: { __typename: "SubmitSuccess", attemptId, redirectUrl: thanksLink(base, freeSessionId(checkout.checkoutId)) }, userErrors: [] };
    }, { orgId: ctx.orgId });
  } catch (error) {
    return failed(refusals(error));
  } finally {
    await recordFunctionRuns(ctx.db, pendingRuns);
  }
}

export async function completionAttempt(ctx: Ctx, attemptId: string) {
  const base = origin(ctx);
  if (!base || !/^[a-f0-9]{64}$/.test(attemptId)) return null;
  const [receipt] = await ctx.db.select({ legacyId: orders.legacyId, placedAt: orders.placedAt, checkoutId: checkouts.id })
    .from(carts)
    .innerJoin(checkouts, and(eq(checkouts.orgId, carts.orgId), eq(checkouts.cartId, carts.id), eq(checkouts.cartVersion, carts.freePaymentVersion)))
    .innerJoin(orders, and(eq(orders.orgId, checkouts.orgId), eq(orders.checkoutId, checkouts.id)))
    .leftJoin(customers, and(eq(customers.orgId, orders.orgId), eq(customers.id, orders.customerId)))
    .where(and(eq(carts.orgId, ctx.orgId), eq(carts.completionAttemptSha256, digest(attemptId)), eq(carts.status, "completed"),
      isNull(customers.redactedAt), eq(orders.statusLinkEpoch, 0), gt(orders.placedAt, new Date(Date.now() - STATUS_LINK_TTL_MS))));
  if (!receipt) return null;
  return {
    __typename: "CartCompletionSuccess", id: attemptId, completedAt: iso(receipt.placedAt),
    orderId: gid("Order", receipt.legacyId), orderUrl: thanksLink(base, freeSessionId(receipt.checkoutId)),
  };
}
