// Stripe reconciliation parity for store credit tenders (alongside gift cards):
// loadOrderRecords and reconcileWindow count store_credit sales in giftCaptured,
// add checkouts.storeCreditMinor into giftApplied, and subtract store_credit refunds
// from refundedMinor so store-credit orders reconcile cleanly with zero false findings.
import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { issueTokens } from "../customer/store.ts";
import { withTx } from "../db/client.ts";
import { carts, checkouts, customerAccountClients, orders, shippingRates, shippingZones } from "../db/schema.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { loadOrderRecords, reconcileWindow } from "./reconcile-run.ts";
import { deliver, sessionObject, stripeEvent } from "./test-support.ts";

const OTTAWA = { country: "CA", address1: "12 Old St", city: "Ottawa", province: "ON", zip: "K1A 0B1" };
const TAG = { archway_env: "test", archway_host: "archway.test" };
const nowSec = () => Math.floor(Date.now() / 1000);

async function signedInCustomer(w: OrderWorld, email: string) {
  const created = await w.ok("POST", "/customers", { email, firstName: "Ada", lastName: "Lovelace" }, 201);
  const customerId = created.id as string;
  const clientId = `reconcile-sc-${randomUUID()}`;
  await w.db.insert(customerAccountClients).values({
    orgId: w.shop.orgId,
    id: randomUUIDv7(),
    clientId,
    redirectUris: ["https://store.example.test/callback"],
  });
  const tokens = await withTx(w.db, (tx) => issueTokens(tx, w.shop.orgId, customerId, clientId, new Date(), "openid email customer-account-api:full", randomUUID()));
  return { customerId, accessToken: tokens.accessToken };
}

describe("Stripe reconciliation store_credit parity", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("reconcile_sc", { stockA: 30 });
    const zoneId = randomUUIDv7();
    await w.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name: "Canada", countries: ["CA"], regions: [] });
    await w.db.insert(shippingRates).values({ orgId: w.shop.orgId, id: randomUUIDv7(), zoneId, name: "Standard", kind: "flat", amountMinor: 500n });
  });

  after(async () => {
    await w.done();
  });

  test("partial store credit + Stripe order reconciles cleanly and reflects store_credit sales and refunds", async () => {
    const email = "reconcile-sc-only@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email);
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, {
      creditAmount: { amount: "15.00", currencyCode: "CAD" },
    }, 200);

    const made = await writeCart({ ...w.shop.ctx, country: "CA" }, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
        buyerIdentity: { email, countryCode: "CA", customerAccessToken: accessToken, deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
      },
    });
    assert.ok(made.cart);
    await w.db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, made.cart.cart.id)));

    const page = await w.app.request(`/checkout/${made.cart.credentials.token}?key=${made.cart.credentials.key}`);
    assert.equal(page.status, 200);
    const [checkout] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, made.cart.cart.id), eq(checkouts.status, "open")));
    assert.equal(checkout.storeCreditMinor, 1500n);
    const stripeDue = Number(checkout.totalMinor! - checkout.storeCreditMinor);
    assert.equal(stripeDue, 1000);

    const pi = `pi_recon_sc_${checkout.id}`;
    const paid = sessionObject({
      checkoutId: checkout.id,
      orgId: w.shop.orgId,
      sessionId: checkout.stripeSessionId!,
      amountTotal: stripeDue,
      currency: "cad",
      email,
      paymentIntent: pi,
      address: { country: "CA", state: "ON", postalCode: "K1A 0B1" },
    });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", paid))).status, 200);

    const now = nowSec();
    await w.db.update(orders).set({ placedAt: new Date(now * 1000) }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
    assert.equal(order.capturedMinor, 2500n);
    assert.equal(order.storeCreditMinor, 1500n);

    const records = await loadOrderRecords(w.db, w.shop.orgId, [order], () => true);
    assert.equal(records.length, 1);
    assert.equal(records[0].giftApplied, 1500n);
    assert.equal(records[0].giftCaptured, 1500n);
    assert.equal(records[0].refundedMinor, 0n);

    const chargeId = `ch_recon_sc_${order.number}`;
    const session = { ...paid, metadata: { ...paid.metadata, ...TAG }, status: "complete", created: now };
    const charge = { id: chargeId, status: "succeeded", payment_intent: pi, amount: stripeDue, amount_captured: stripeDue, amount_refunded: 0, currency: "cad", created: now, metadata: { org_id: w.shop.orgId, ...TAG } };
    w.stripe.listedSessions.push(session);
    w.stripe.listedCharges.push(charge);

    const clean = await reconcileWindow(w.db, w.stripe, { orgId: w.shop.orgId, since: now - 3600, until: now + 3600, env: "test", host: "archway.test" });
    assert.equal(clean.orders, 1);
    assert.deepEqual(clean.differences, []);

    // Refund 1800n (1500n store credit + 300n Stripe): store_credit refund must be excluded from Stripe refundedMinor.
    const refundRes = await w.ok("POST", `/orders/${order.number}/refunds`, { amountMinor: 1800, reason: "partial return" }, 201);
    assert.ok(refundRes.allocation.some((a: { tender: string; amountMinor: string }) => a.tender === "store_credit" && a.amountMinor === "1500"));
    const stripeRefund = w.stripe.refundCalls.at(-1)!;
    const stripeRefundAmount = Number(stripeRefund.params.amount);
    assert.equal(stripeRefundAmount, 300);
    const [afterRefund] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    assert.equal(afterRefund.refundedMinor, 1800n);
    const afterRecords = await loadOrderRecords(w.db, w.shop.orgId, [afterRefund], () => true);
    assert.equal(afterRecords[0].refundedMinor, 300n);
    assert.equal(afterRecords[0].refunds?.length, 1);

    w.stripe.refundsByCharge.set(chargeId, [{ id: stripeRefund.id, amount: stripeRefundAmount, status: "succeeded" }]);
    w.stripe.listedCharges = w.stripe.listedCharges.map((c) => ((c as { id: string }).id === chargeId ? { ...(c as Record<string, unknown>), amount_refunded: stripeRefundAmount } : c));
    const afterClean = await reconcileWindow(w.db, w.stripe, { orgId: w.shop.orgId, since: now - 3600, until: now + 3600, env: "test", host: "archway.test" });
    assert.deepEqual(afterClean.differences, []);

    // A genuine Stripe capture mismatch on the same store-credit order is still detected.
    w.stripe.listedCharges = w.stripe.listedCharges.map((c) => ((c as { id: string }).id === chargeId ? { ...(c as Record<string, unknown>), amount_captured: stripeDue - 100 } : c));
    const mismatch = await reconcileWindow(w.db, w.stripe, { orgId: w.shop.orgId, since: now - 3600, until: now + 3600, env: "test", host: "archway.test" });
    assert.ok(mismatch.differences.some((d) => d.kind === "captured" && d.ref.includes(chargeId)));
    w.stripe.listedCharges = w.stripe.listedCharges.map((c) => ((c as { id: string }).id === chargeId ? { ...(c as Record<string, unknown>), amount_captured: stripeDue } : c));
  });

  test("combined gift card + store credit + Stripe order sums both tenders in giftApplied and giftCaptured", async () => {
    const email = "reconcile-sc-combo@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email);
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, {
      creditAmount: { amount: "10.00", currencyCode: "CAD" },
    }, 200);
    await withTx(w.db, (tx) => issueGiftCard(tx, w.shop.orgId, {
      initialMinor: 500, currency: "CAD", codeSha256: codeHash("RECONSC000000001"), lastCharacters: "0001", expiresAt: null, note: null,
    }, "test", randomUUIDv7()));

    const made = await writeCart({ ...w.shop.ctx, country: "CA" }, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
        giftCardCodes: ["RECONSC000000001"],
        buyerIdentity: { email, countryCode: "CA", customerAccessToken: accessToken, deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
      },
    });
    assert.ok(made.cart);
    await w.db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, made.cart.cart.id)));

    const page = await w.app.request(`/checkout/${made.cart.credentials.token}?key=${made.cart.credentials.key}`);
    assert.equal(page.status, 200);
    const [checkout] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, made.cart.cart.id), eq(checkouts.status, "open")));
    assert.equal(checkout.giftCardMinor, 500n);
    assert.equal(checkout.storeCreditMinor, 1000n);
    const stripeDue = Number(checkout.totalMinor! - checkout.giftCardMinor - checkout.storeCreditMinor);
    assert.equal(stripeDue, 1000);

    const pi = `pi_recon_combo_${checkout.id}`;
    const paid = sessionObject({
      checkoutId: checkout.id,
      orgId: w.shop.orgId,
      sessionId: checkout.stripeSessionId!,
      amountTotal: stripeDue,
      currency: "cad",
      email,
      paymentIntent: pi,
      address: { country: "CA", state: "ON", postalCode: "K1A 0B1" },
    });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", paid))).status, 200);

    const now = nowSec();
    await w.db.update(orders).set({ placedAt: new Date(now * 1000) }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
    const records = await loadOrderRecords(w.db, w.shop.orgId, [order], () => true);
    assert.equal(records[0].giftApplied, 1500n);
    assert.equal(records[0].giftCaptured, 1500n);

    w.stripe.listedSessions.push({ ...paid, metadata: { ...paid.metadata, ...TAG }, status: "complete", created: now });
    w.stripe.listedCharges.push({ id: `ch_recon_combo_${order.number}`, status: "succeeded", payment_intent: pi, amount: stripeDue, amount_captured: stripeDue, amount_refunded: 0, currency: "cad", created: now, metadata: { org_id: w.shop.orgId, ...TAG } });

    const result = await reconcileWindow(w.db, w.stripe, { orgId: w.shop.orgId, since: now - 3600, until: now + 3600, env: "test", host: "archway.test" });
    assert.equal(result.orders, 2);
    assert.deepEqual(result.differences, []);
  });
});
