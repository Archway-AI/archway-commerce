import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { releaseCheckout } from "../checkout/release.ts";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { issueTokens } from "../customer/store.ts";
import { availableStoreCreditMinor } from "../customer/store-credit-tender.ts";
import { withTx } from "../db/client.ts";
import { carts, checkouts, customerAccountClients, orders, paymentTransactions, shippingRates, shippingZones, storeCreditEntries, storeCreditHolds } from "../db/schema.ts";
import { orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

const OTTAWA = { country: "CA", address1: "12 Old St", city: "Ottawa", province: "ON", zip: "K1A 0B1" };

async function signedInCustomer(w: OrderWorld, email: string) {
  const created = await w.ok("POST", "/customers", { email, firstName: "Ada", lastName: "Lovelace" }, 201);
  const customerId = created.id as string;
  const clientId = `w3b3-client-${randomUUID()}`;
  await w.db.insert(customerAccountClients).values({
    orgId: w.shop.orgId,
    id: randomUUIDv7(),
    clientId,
    redirectUris: ["https://store.example.test/callback"],
  });
  const tokens = await withTx(w.db, (tx) => issueTokens(tx, w.shop.orgId, customerId, clientId, new Date(), "openid email customer-account-api:full", randomUUID()));
  return { customerId, accessToken: tokens.accessToken, sessionId: tokens.sessionId };
}

describe("Wave UX-3b-3: Order edit shipping lines & store credit checkout redemption", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("w3b3", { stockA: 30 });
    const zoneId = randomUUIDv7();
    await w.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name: "Canada", countries: ["CA"], regions: [] });
    await w.db.insert(shippingRates).values({ orgId: w.shop.orgId, id: randomUUIDv7(), zoneId, name: "Standard", kind: "flat", amountMinor: 500n });
  });

  after(async () => {
    await w.done();
  });

  test("order edit shipping lines: add, update, remove, commit shipping-only edit, and re-open next session", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const beforeDetail = (await w.admin("GET", `/orders/${order.number}`)).json;
    const placedShipping = BigInt(beforeDetail.order.totals.shippingMinor);
    const placedTotal = BigInt(beforeDetail.order.totals.totalMinor);

    const begun = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    assert.equal(begun.totals.shippingMinor, placedShipping.toString());
    assert.equal(begun.totals.shippingDifferenceMinor, "0");

    // 1. Add an Express shipping fee of $10.00
    const added = await w.ok("POST", `/edit-sessions/${begun.id}/shipping-lines`, {
      title: "Express upgrade",
      price: { amount: "10.00", currencyCode: "CAD" },
    }, 201);
    const feeId = added.addedShippingLineId as string;
    assert.ok(feeId);
    assert.equal(added.calculatedOrder.totals.shippingDifferenceMinor, "1000");
    assert.equal(added.calculatedOrder.totals.shippingMinor, (placedShipping + 1000n).toString());
    assert.equal(added.calculatedOrder.totals.totalMinor, (placedTotal + 1000n).toString());
    assert.equal(added.calculatedOrder.balance.kind, "owed");
    assert.equal(added.calculatedOrder.balance.amountMinor, "1000");

    // 2. Update the added shipping line to $12.50
    const updated = await w.ok("PATCH", `/edit-sessions/${begun.id}/shipping-lines/${feeId}`, {
      title: "Priority courier",
      price: { amount: "12.50", currencyCode: "CAD" },
    });
    assert.equal(updated.calculatedOrder.totals.shippingDifferenceMinor, "1250");
    assert.equal(updated.calculatedOrder.shippingLines.find((s: Json) => s.id === feeId).title, "Priority courier");

    // 3. Commit shipping-only edit (zero line item changes)
    const committed = await w.ok("POST", `/edit-sessions/${begun.id}/commit`, {
      by: "mike",
      staffNote: "Customer requested courier",
      collectBalance: "later",
    }, 201);
    assert.equal(committed.orderEdit.shippingDifferenceMinor, "1250");
    assert.equal(committed.orderEdit.priceDifferenceMinor, "1250");
    assert.equal(committed.orderEdit.shippingChanges.length, 1);
    assert.equal(committed.orderEdit.shippingChanges[0].op, "add_shipping");
    assert.equal(committed.balance.kind, "owed");
    assert.equal(committed.balance.amountMinor, "1250");

    // Verify order detail reflects edited shipping and total
    const afterDetail = (await w.admin("GET", `/orders/${order.number}`)).json;
    assert.equal(afterDetail.order.currentShippingMinor, (placedShipping + 1250n).toString());
    assert.equal(afterDetail.order.currentTotalMinor, (placedTotal + 1250n).toString());
    assert.equal(afterDetail.order.amountOwedMinor, "1250");

    // 4. Begin a second edit session and remove the courier fee
    const second = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    assert.ok(second.shippingLines.some((s: Json) => s.id === feeId && s.title === "Priority courier" && s.priceMinor === "1250"));
    const removed = await w.ok("DELETE", `/edit-sessions/${second.id}/shipping-lines/${feeId}`, undefined);
    assert.equal(removed.calculatedOrder.totals.shippingDifferenceMinor, "-1250");
    assert.equal(removed.calculatedOrder.totals.shippingMinor, placedShipping.toString());
    const committed2 = await w.ok("POST", `/edit-sessions/${second.id}/commit`, { by: "mike", collectBalance: "later" }, 201);
    assert.equal(committed2.orderEdit.shippingDifferenceMinor, "-1250");
    assert.equal(committed2.balance.kind, "settled");
  });

  test("store credit checkout redemption: guest isolation, partial hold/commit/release, 100% Stripe-free path, and refund back to ledger", async () => {
    const email = "storecredit-buyer@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email);
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, {
      creditAmount: { amount: "15.00", currencyCode: "CAD" },
    }, 200);

    // 1. Guest cart with the customer's email MUST NOT see or apply store credit
    const guestCart = await writeCart({ ...w.shop.ctx, country: "CA" }, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
        buyerIdentity: { email, countryCode: "CA", deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
      },
    });
    assert.ok(guestCart.cart);
    const guestRes = await w.app.request(`/checkout/${guestCart.cart.credentials.token}?key=${guestCart.cart.credentials.key}`);
    assert.equal(guestRes.status, 200);
    const guestHtml = await guestRes.text();
    assert.doesNotMatch(guestHtml, /store-credit-toggle/, "guest checkout must never render store credit toggle");
    const [guestCheckout] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, guestCart.cart.cart.id), eq(checkouts.status, "open")));
    assert.equal(guestCheckout.storeCreditMinor, 0n);

    const guestToggle = await w.app.request(`/checkouts/cn/${guestCart.cart.credentials.token}/store-credit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: guestCart.cart.credentials.key, sessionId: guestCheckout.stripeSessionId, apply: true }),
    });
    assert.equal(guestToggle.status, 422);

    // 2. Signed-in customer sees store credit toggle, applies CAD 15.00 toward a CAD 25.00 checkout (20.00 item + 5.00 shipping)
    const memberCart = await writeCart({ ...w.shop.ctx, country: "CA" }, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
        buyerIdentity: { email, countryCode: "CA", customerAccessToken: accessToken, deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
      },
    });
    assert.ok(memberCart.cart);
    const page1 = await w.app.request(`/checkout/${memberCart.cart.credentials.token}?key=${memberCart.cart.credentials.key}`);
    assert.equal(page1.status, 200);
    const html1 = await page1.text();
    assert.match(html1, /id="store-credit-toggle"/, "signed-in customer with balance sees store credit toggle");
    assert.match(html1, /Apply store credit/, "shows Apply store credit prompt");

    const [open1] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, memberCart.cart.cart.id), eq(checkouts.status, "open")));
    const toggleOn = await w.app.request(`/checkouts/cn/${memberCart.cart.credentials.token}/store-credit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: memberCart.cart.credentials.key, sessionId: open1.stripeSessionId, apply: true }),
    });
    assert.equal(toggleOn.status, 200);
    assert.deepEqual(await toggleOn.json(), { useStoreCredit: true });

    // Reload checkout: holds CAD 15.00 and asks Stripe only for CAD 10.00
    const page2 = await w.app.request(`/checkout/${memberCart.cart.credentials.token}?key=${memberCart.cart.credentials.key}`);
    assert.equal(page2.status, 200);
    const html2 = await page2.text();
    assert.match(html2, /Remove store credit/);
    assert.match(html2, /Store credit/);

    const [open2] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, memberCart.cart.cart.id), eq(checkouts.status, "open")));
    assert.equal(open2.storeCreditMinor, 1500n);
    assert.equal(open2.storeCreditCustomerId, customerId);
    const [hold] = await w.db.select().from(storeCreditHolds).where(and(eq(storeCreditHolds.orgId, w.shop.orgId), eq(storeCreditHolds.checkoutId, open2.id)));
    assert.equal(hold.status, "pending");
    assert.equal(hold.amountMinor, 1500n);

    // Held balance cannot be double-spent by an admin debit while checkout is open
    const blockedDebit = await w.admin("POST", `/customers/${customerId}/store-credit/debit`, {
      debitAmount: { amount: "1.00", currencyCode: "CAD" },
    });
    assert.equal(blockedDebit.status, 409);

    // Releasing the checkout releases the hold and makes CAD 15.00 spendable again
    await withTx(w.db, (tx) => releaseCheckout(tx, w.shop.orgId, open2.id));
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 1500n);

    // Re-open checkout and complete partial payment via Stripe webhook (CAD 10.00 on Stripe + CAD 15.00 store credit)
    const page3 = await w.app.request(`/checkout/${memberCart.cart.credentials.token}?key=${memberCart.cart.credentials.key}`);
    assert.equal(page3.status, 200);
    const [open3] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, memberCart.cart.cart.id), eq(checkouts.status, "open")));
    assert.equal(open3.storeCreditMinor, 1500n);
    const stripeDue = Number(open3.totalMinor! - open3.storeCreditMinor);
    assert.equal(stripeDue, 1000);

    const paidEvent = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: open3.id,
      orgId: w.shop.orgId,
      sessionId: open3.stripeSessionId!,
      amountTotal: stripeDue,
      currency: "cad",
      email,
      paymentIntent: `pi_sc_${open3.id}`,
      address: { country: "CA", state: "ON", postalCode: "K1A 0B1" },
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, paidEvent)).status, 200);

    const [partialOrder] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, open3.id)));
    assert.equal(partialOrder.financialStatus, "paid");
    assert.equal(partialOrder.storeCreditMinor, 1500n);
    assert.equal(partialOrder.capturedMinor, open3.totalMinor);
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 0n);

    const txns = await w.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, w.shop.orgId), eq(paymentTransactions.orderId, partialOrder.id)));
    assert.ok(txns.some((t) => t.provider === "store_credit" && t.kind === "sale" && t.status === "succeeded" && t.amountMinor === 1500n));
    assert.ok(txns.some((t) => t.provider === "stripe" && t.kind === "sale" && t.status === "succeeded" && t.amountMinor === 1000n));

    const partialDetail = (await w.admin("GET", `/orders/${partialOrder.number}`)).json;
    assert.equal(partialDetail.order.storeCreditMinor, "1500");
    assert.ok(partialDetail.timeline.some((e: Json) => String(e.detail).includes("store_credit")));

    // 3. Full 100% store credit coverage -> $0 Stripe-free checkout path + refund back to store credit ledger
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, {
      creditAmount: { amount: "50.00", currencyCode: "CAD" },
    }, 200);
    const fullCart = await writeCart({ ...w.shop.ctx, country: "CA" }, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
        buyerIdentity: { email, countryCode: "CA", customerAccessToken: accessToken, deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
      },
    });
    assert.ok(fullCart.cart);
    await w.db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, fullCart.cart.cart.id)));

    const stripeCountBefore = w.stripe.sessions.size;
    const reviewRes = await w.app.request(`/checkout/${fullCart.cart.credentials.token}?key=${fullCart.cart.credentials.key}`);
    assert.equal(reviewRes.status, 200, "100% store credit checkout renders review page on GET");
    const reviewHtml = await reviewRes.text();
    const action = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(reviewHtml)?.[1] ?? "";
    const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(reviewHtml)?.[1] ?? "";
    const freeRes = await w.app.request(action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
      body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
    });
    assert.equal(freeRes.status, 303, "100% store credit order places on POST and redirects to thank-you page");
    const location = freeRes.headers.get("location") ?? "";
    assert.match(location, /\/orders\/thanks\?session_id=free_/);
    assert.equal(w.stripe.sessions.size, stripeCountBefore, "zero Stripe sessions created when store credit covers 100%");

    const [fullCheckout] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, fullCart.cart.cart.id)));
    const [fullOrder] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, fullCheckout.id)));
    assert.equal(fullOrder.financialStatus, "paid");
    assert.equal(fullOrder.storeCreditMinor, 2500n);
    assert.equal(fullOrder.capturedMinor, 2500n);
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 2500n);

    // Thank-you page shows Store credit payment method
    const thanksRes = await w.app.request(location);
    assert.equal(thanksRes.status, 200);
    const thanksHtml = await thanksRes.text();
    assert.match(thanksHtml, /Store credit/);

    // Refund full 100% store-credit order -> restores balance in cm__store_credit_entries
    const refundRes = await w.ok("POST", `/orders/${fullOrder.number}/refunds`, {
      amountMinor: 2500,
      reason: "Buyer cancelled",
    }, 201);
    assert.ok(refundRes.allocation.some((a: Json) => a.tender === "store_credit" && a.amountMinor === "2500"));
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 5000n);

    const creditEntries = await w.db.select().from(storeCreditEntries).where(and(eq(storeCreditEntries.orgId, w.shop.orgId), eq(storeCreditEntries.customerId, customerId)));
    assert.ok(creditEntries.some((e) => e.kind === "debit" && e.requestId === `checkout:${fullCheckout.id}`));
    assert.ok(creditEntries.some((e) => e.kind === "credit" && e.amountMinor === 2500n && e.requestId.startsWith("refund:")));
  });
});
