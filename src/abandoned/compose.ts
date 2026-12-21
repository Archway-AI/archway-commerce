// The reminder message for one `checkouts/abandoned` outbox row, built when it is sent from what the cart holds now.
// It answers "skip" (with the reason) when the reminder no longer makes sense: the shopper paid, the cart is gone, the address is erased.
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { carts, checkouts, customers, orders, redactedEmails, shops } from "../db/schema.ts";
import { emailHash } from "../customer/privacy.ts";
import type { SnapshotLine } from "../checkout/start.ts";
import type { EmailDeps } from "../email/config.ts";
import { customerVars, renderAbandonedCheckoutNotification } from "../notifications/deliver-hook.ts";
import type { Rendered } from "../email/templates.ts";

export type Composed = { skip: string } | ({ to: string } & Rendered);

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function composeAbandoned(db: Db, deps: EmailDeps, orgId: string, payload: Record<string, unknown>, outboxId?: string): Promise<Composed> {
  const cartId = typeof payload.cartId === "string" && UUID.test(payload.cartId) ? payload.cartId : null;
  const checkoutId = typeof payload.checkoutId === "string" && UUID.test(payload.checkoutId) ? payload.checkoutId : null;
  if (!cartId || !checkoutId) throw new Error("outbox payload has no cart");
  const [cart] = await db.select().from(carts).where(and(eq(carts.orgId, orgId), eq(carts.id, cartId)));
  if (!cart) return { skip: "the cart no longer exists" };
  const [checkout] = await db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
  if (!checkout) return { skip: "the checkout no longer exists" };
  if (!cart.buyerEmail) return { skip: "the cart has no email address" };
  // Stop on order: the cart was paid, or a live order came from one of its checkouts, or the same address bought since.
  if (cart.status === "completed") return { skip: "the cart was completed" };
  const [paid] = await db.select({ id: orders.id }).from(orders).innerJoin(checkouts, and(eq(checkouts.orgId, orders.orgId), eq(checkouts.id, orders.checkoutId)))
    .where(and(eq(orders.orgId, orgId), eq(checkouts.cartId, cartId), sql`${orders.status} <> 'cancelled'`)).limit(1);
  if (paid) return { skip: "an order was placed" };
  const [bought] = await db.select({ id: orders.id }).from(orders)
    .where(and(eq(orders.orgId, orgId), sql`lower(${orders.email}) = lower(${cart.buyerEmail})`, sql`${orders.createdAt} >= ${checkout.createdAt}`, sql`${orders.status} <> 'cancelled'`)).limit(1);
  if (bought) return { skip: "the same address placed an order since" };
  const [customer] = await db.select({ erased: customers.redactedAt, accepts: customers.acceptsMarketing, decided: customers.marketingConsentAt, first: customers.firstName, last: customers.lastName }).from(customers)
    .where(and(eq(customers.orgId, orgId), eq(customers.email, cart.buyerEmail.toLowerCase()))).limit(1);
  if (customer?.decided && !customer.accepts) return { skip: "the customer opted out of marketing" };
  if (customer?.erased) return { skip: "the customer was erased" };
  const [suppressed] = await db.select({ h: redactedEmails.emailSha256 }).from(redactedEmails).where(and(eq(redactedEmails.orgId, orgId), eq(redactedEmails.emailSha256, emailHash(cart.buyerEmail)))).limit(1);
  if (suppressed) return { skip: "the address was erased and is suppressed" };

  const [shop] = await db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, orgId));
  const lines = (checkout.lines as SnapshotLine[]).map((l) => ({
    title: l.productTitle, variantTitle: l.variantTitle, quantity: l.quantity, unitMinor: BigInt(l.unitMinor),
  }));
  const rendered = await renderAbandonedCheckoutNotification(db, orgId, {
    shopName: shop?.name ?? "", currency: checkout.currency, lines, subtotalMinor: checkout.subtotalMinor,
    // The cart's key is stored only as a hash, so no link back to this exact checkout can be made; the shop's own cart page holds the cart in the shopper's browser.
    resumeUrl: deps.storefrontUrl ? `${deps.storefrontUrl}/cart` : undefined,
  }, { outboxId, shopUrl: deps.storefrontUrl, publicUrl: deps.publicUrl, customer: customerVars(customer?.first, customer?.last, cart.buyerEmail) });
  if (rendered.disabled) return { skip: "notification disabled" };
  return { to: cart.buyerEmail, subject: rendered.subject, html: rendered.html, text: rendered.text };
}
