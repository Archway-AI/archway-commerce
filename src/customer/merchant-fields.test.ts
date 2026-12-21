import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { cartGid, writeCart } from "../cart/cart.ts";
import { checkouts, orders, shops } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import { withTx } from "../db/client.ts";
import { beginCheckout, deliver, seedShop, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { ALL_SCOPES } from "./clients.ts";
import { issueTokens, revokeSession } from "./store.ts";
import { newClient } from "./test-support.ts";

test("customerUpdate replaces merchant fields and charges tax only to buyers without a verified exemption", async () => {
  const w = await orderWorld("merchant_fields");
  try {
    const email = "wholesale@example.test";
    const added = await w.ok("POST", "/customers", { email }, 201);
    for (const patch of [{ tags: [3] }, { taxExempt: "true" }, { note: {} }]) {
      const bad = await w.admin("PATCH", `/customers/${added.id}`, { expectedVersion: added.version, ...patch });
      assert.equal(bad.status, 400);
      assert.deepEqual(bad.json.userErrors[0].field, Object.keys(patch));
    }
    const fields = { tags: ["Wholesale", "Preferred"], note: "Call before delivery", taxExempt: true };
    await w.ok("PATCH", `/customers/${added.id}`, { expectedVersion: added.version, ...fields });
    const read = (await w.admin("GET", `/customers?email=${email}`)).json.customer;
    for (const [key, value] of Object.entries(fields)) assert.deepEqual(read[key], value);
    assert.equal((await w.events("customers/update")).at(-1)?.tax_exempt, true);
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));

    const lines = [{ variant: w.shop.B, quantity: 1 }];
    const guest = await beginCheckout(w.app, w.shop, w.stripe, lines, [], email);
    assert.equal(guest.session.params.automatic_tax?.enabled, true);
    const client = await newClient(w.db, w.shop.orgId);
    const { accessToken, sessionId } = await withTx(w.db, (tx) => issueTokens(tx, w.shop.orgId, added.id, client.clientId, new Date(), ALL_SCOPES.join(" ")));
    const input = { buyerIdentity: { customerAccessToken: accessToken }, lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }] };
    const foreign = await seedShop(w.db);
    const refused = await writeCart(foreign.ctx, { kind: "create", input });
    assert.equal(refused.userErrors.length, 1);
    const verified = await writeCart(w.shop.ctx, { kind: "create", input });
    assert.deepEqual(verified.userErrors, []);
    const { credentials } = verified.cart!;
    const started = await w.app.request(`/checkout/${credentials.token}?key=${credentials.key}`);
    assert.ok([200, 303].includes(started.status));
    assert.equal(w.stripe.last().params.automatic_tax?.enabled ?? false, false);
    // An Elements session takes the buyer's email through the page (updateEmail): Stripe refuses that call when customer_email is already set.
    assert.equal(w.stripe.last().params.customer_email, undefined);
    const [snapshot] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, verified.cart!.cart.id)));
    assert.equal(snapshot.taxMode, "none");
    const switched = await writeCart(w.shop.ctx, { kind: "buyer", buyerIdentity: { email: "other@example.test" } }, cartGid(credentials));
    assert.deepEqual(switched.userErrors, []);
    await w.app.request(`/checkout/${credentials.token}?key=${credentials.key}`);
    assert.equal(w.stripe.last().params.automatic_tax?.enabled, true);

    const walletCart = await writeCart(w.shop.ctx, { kind: "create", input });
    assert.deepEqual(walletCart.userErrors, []);
    const wallet = walletCart.cart!.credentials;
    await w.app.request(`/checkout/${wallet.token}?key=${wallet.key}`);
    const [quote] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, walletCart.cart!.cart.id)));
    const paid = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: quote.id, orgId: w.shop.orgId, sessionId: quote.stripeSessionId!, amountTotal: Number(quote.totalMinor),
      email: "wallet@example.test",
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    const [settled] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, quote.id)));
    assert.ok(settled.holdReason?.includes("tax exemption"), "a tax exemption cannot pass to the wallet's different customer");

    const rebound = await writeCart(w.shop.ctx, { kind: "buyer", buyerIdentity: { customerAccessToken: accessToken } }, cartGid(credentials));
    assert.deepEqual(rebound.userErrors, []);
    await revokeSession(w.db, w.shop.orgId, sessionId, new Date());
    await w.app.request(`/checkout/${credentials.token}?key=${credentials.key}`);
    assert.equal(w.stripe.last().params.automatic_tax?.enabled, true, "signing out removes the exemption from this cart");

    const linesForDraft = [{ variantId: w.shop.B.id, quantity: 1 }];
    const draft = (await w.ok("POST", "/draft-orders", { lines: linesForDraft, customerId: added.id, taxMinor: 87 }, 201)).draftOrder;
    assert.equal(draft.totals.taxMinor, "0");
    const editedDraft = (await w.ok("PATCH", `/draft-orders/${draft.id}`, { expectedVersion: draft.version, taxMinor: 91 })).draftOrder;
    assert.equal(editedDraft.totals.taxMinor, "0");
    await w.ok("PATCH", `/customers/${added.id}`, { expectedVersion: read.version, tags: [], note: null, taxExempt: false });
    const cleared = (await w.admin("GET", "/customers")).json.customers.find((c: { id: string }) => c.id === added.id);
    assert.deepEqual([cleared.tags, cleared.note, cleared.taxExempt], [[], null, false]);
  } finally {
    await w.done();
  }
});
