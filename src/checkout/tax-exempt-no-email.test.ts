// P2-7: a checkout priced tax-exempt for a customer, paid through a Stripe session that carried no email, still becomes an order.
// The order has no customer, so it cannot belong to the exempt one: it is held for a person, as a mismatched customer is.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkouts, customers, orders } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { beginCheckout, deliver, sessionObject, stripeEvent } from "./test-support.ts";

describe("a tax-exempt checkout paid with no buyer email", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("taxexemptnoemail"); });
  after(async () => { await w.done(); });

  test("makes the order and holds it instead of failing the webhook", async () => {
    const [exempt] = await w.db.insert(customers).values({ orgId: w.shop.orgId, id: randomUUIDv7(), legacyId: 9301n, email: "exempt@example.com" }).returning();
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }]);
    await w.db.update(checkouts).set({ taxExemptCustomerId: exempt.id }).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, started.checkout.id)));
    const session = sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor) }) as Record<string, any>;
    session.customer_email = null;
    session.customer_details = { ...session.customer_details, email: null };
    const res = await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", session));
    assert.equal(res.status, 200, await res.text());
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    assert.ok(order, "the order was made");
    assert.equal(order.customerId, null);
    assert.match(order.holdReason ?? "", /different customer than the checkout's tax exemption/);
  });
});
