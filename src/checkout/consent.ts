// A shopper's choice follows the cart. An untouched country default belongs only to the checkout that showed it.
//
// The choice is kept on the open checkout, and on its cart (so the next checkout of the same cart starts with it), as a hidden attribute (a name starting with an underscore is the usual way to keep a value out of what
// the shopper and the shop's staff read), so it needs no table of its own. The page sets it as the shopper changes the box (POST /checkouts/cn/<token>),
// and the order code (orders.ts) reads it once the order is made: it records the customer's consent, source `checkout`, and leaves the attribute off the order.
import { and, eq, inArray, or } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import type { Db, Queryable } from "../db/client.ts";
import { carts, checkouts } from "../db/schema.ts";
import { readCheckoutSettings } from "../shop/preferences.ts";

export const MARKETING_KEY = "_accepts_marketing";
/** The page's optional phone (Settings > Checkout OPTIONAL), kept on the open checkout only, never on the cart. */
export const PHONE_KEY = "_shipping_phone";

type Attribute = { key: string; value: string };

/** An explicit no must survive a reload in a country where the box starts checked. */
export function marketingChoice(attributes: readonly Attribute[] | null | undefined): boolean | undefined {
  const choice = attributes?.find((a) => a.key === MARKETING_KEY);
  return choice ? choice.value === "true" : undefined;
}

/** A saved choice wins. Otherwise the final delivery country must qualify both on the page and at order time. */
export async function acceptsMarketing(db: Queryable, checkout: typeof checkouts.$inferSelect, country: string | null | undefined) {
  const choice = marketingChoice(checkout.attributes);
  if (choice !== undefined) return choice;
  if (!country || !checkout.shippingOptions?.emailMarketingPreselectCountries?.includes(country)) return false;
  const settings = await readCheckoutSettings(db, checkout.orgId);
  return settings.emailMarketingPreselectCountries.includes(country);
}

/** The attributes without the hidden marketing choice: the ones the shopper and the shop know about. */
export const withoutMarketing = <T extends Attribute>(attributes: readonly T[] | null | undefined): T[] =>
  (attributes ?? []).filter((a) => a.key !== MARKETING_KEY);

const PROVIDER_SESSION_PROVIDERS = ["braintree", "nmi", "authorizenet", "paypal", "adyen"] as const;

/**
 * Sets the choice on the open checkout of cart `token` whose Stripe session is `sessionId`. Both must belong to the same checkout: the session id
 * is the page's own secret, and the token in the path keeps one shopper's page from changing another's. `hostOrgId`, the shop whose verified domain
 * the request came to, keeps one shop's domain from changing another shop's checkout. Returns false when there is no such open checkout.
 */
export async function setMarketingChoice(db: Db, token: string, sessionId: string, accepts: boolean, hostOrgId?: string): Promise<boolean> {
  return withTx(db, async (tx) => {
    const [found] = await tx.select({ orgId: checkouts.orgId, id: checkouts.id, cartId: checkouts.cartId })
      .from(checkouts).innerJoin(carts, and(eq(carts.orgId, checkouts.orgId), eq(carts.id, checkouts.cartId)))
      .where(and(or(eq(checkouts.stripeSessionId, sessionId), and(inArray(checkouts.paymentProvider, PROVIDER_SESSION_PROVIDERS), eq(checkouts.providerSessionId, sessionId))), eq(carts.token, token), eq(checkouts.status, "open"), hostOrgId ? eq(carts.orgId, hostOrgId) : undefined));
    if (!found) return false;
    // Match writeCart's offer path: lock cart first, then recheck the open checkout under its own lock.
    const [cart] = await tx.select({ attributes: carts.attributes }).from(carts).where(and(eq(carts.orgId, found.orgId), eq(carts.id, found.cartId))).for("update");
    if (!cart) return false;
    const [row] = await tx.select({ orgId: checkouts.orgId, id: checkouts.id, attributes: checkouts.attributes }).from(checkouts)
      .where(and(eq(checkouts.orgId, found.orgId), eq(checkouts.id, found.id), eq(checkouts.status, "open"))).for("update");
    if (!row) return false;
    const choice = { key: MARKETING_KEY, value: String(accepts) };
    const attributes = [...withoutMarketing(row.attributes), choice];
    await tx.update(checkouts).set({ attributes }).where(and(eq(checkouts.orgId, row.orgId), eq(checkouts.id, row.id)));
    // A page that is opened again starts a new checkout from the cart, so the cart keeps the choice too. Its version is left alone: this is not an edit of the cart.
    await tx.update(carts).set({ attributes: [...withoutMarketing(cart.attributes), choice] }).where(and(eq(carts.orgId, found.orgId), eq(carts.id, found.cartId)));
    return true;
  });
}

/** The attributes the shopper and the shop know about: without the hidden marketing choice and page phone. What an order keeps. */
export const withoutHidden = <T extends Attribute>(attributes: readonly T[] | null | undefined): T[] =>
  (attributes ?? []).filter((a) => a.key !== MARKETING_KEY && a.key !== PHONE_KEY);

/** The phone the page kept on this checkout, or null. */
export const pagePhoneOf = (attributes: readonly Attribute[] | null | undefined): string | null =>
  (attributes ?? []).find((a) => a.key === PHONE_KEY)?.value ?? null;

/** A phone as a shopper may type it: digits with +, spaces, dots, dashes and brackets, at least 7 digits, at most 32 characters. */
export const isPhone = (value: string): boolean => value.length <= 32 && /^\+?[\d\s().-]+$/.test(value) && value.replace(/\D/g, "").length >= 7;

/**
 * Sets (or with null clears) the page's optional phone on the open checkout of cart `token` whose Stripe session is `sessionId`, as
 * setMarketingChoice does. Only when the shop's Settings > Checkout says OPTIONAL: with REQUIRED the Stripe session collects the phone, and with
 * DONT_INCLUDE the shop asks for none. Returns "saved", "refused" (that setting is not OPTIONAL) or "not_found".
 */
export async function setPagePhone(db: Db, token: string, sessionId: string, phone: string | null, hostOrgId?: string): Promise<"saved" | "refused" | "not_found"> {
  return withTx(db, async (tx) => {
    const [found] = await tx.select({ orgId: checkouts.orgId, id: checkouts.id })
      .from(checkouts).innerJoin(carts, and(eq(carts.orgId, checkouts.orgId), eq(carts.id, checkouts.cartId)))
      .where(and(or(eq(checkouts.stripeSessionId, sessionId), and(inArray(checkouts.paymentProvider, PROVIDER_SESSION_PROVIDERS), eq(checkouts.providerSessionId, sessionId))), eq(carts.token, token), eq(checkouts.status, "open"), hostOrgId ? eq(carts.orgId, hostOrgId) : undefined));
    if (!found) return "not_found";
    if ((await readCheckoutSettings(tx, found.orgId)).shippingPhone !== "OPTIONAL") return "refused";
    const [row] = await tx.select({ orgId: checkouts.orgId, id: checkouts.id, attributes: checkouts.attributes }).from(checkouts)
      .where(and(eq(checkouts.orgId, found.orgId), eq(checkouts.id, found.id), eq(checkouts.status, "open"))).for("update");
    if (!row) return "not_found";
    const attributes = [...(row.attributes ?? []).filter((a) => a.key !== PHONE_KEY), ...(phone ? [{ key: PHONE_KEY, value: phone }] : [])];
    await tx.update(checkouts).set({ attributes }).where(and(eq(checkouts.orgId, row.orgId), eq(checkouts.id, row.id)));
    return "saved";
  });
}
