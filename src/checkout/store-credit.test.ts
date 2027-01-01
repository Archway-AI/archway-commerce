// PG18 regression tests for 100%-store-credit and gift-card + store-credit zero-due checkouts:
// GET renders a non-mutating final review screen (both with Stripe configured and without a payment provider),
// POST /complete confirms idempotently, and balance drift or token tampering is refused with zero debit.
import assert from "node:assert/strict";
import { createHash, randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { availableStoreCreditMinor } from "../customer/store-credit-tender.ts";
import { withTx } from "../db/client.ts";
import { carts, checkouts, giftCards, landedCostAccounts, locations, orders, paymentTransactions, shops, shopSettingsRows, storeCreditEntries, storeCreditHolds } from "../db/schema.ts";
import { issueGiftCard } from "../giftcards/store.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { checkInvariants } from "./invariants.ts";
import { fakeDeps, levelOf, signedInCustomer, testApp } from "./test-support.ts";

const OTTAWA = {
  firstName: "Ada",
  lastName: "Lovelace",
  address1: "150 Elgin St",
  city: "Ottawa",
  province: "ON",
  country: "CA",
  zip: "K2P 1L4",
};

const SECRET = "store-credit-zero-due-test-secret-0123456789abcdef";

function extractReviewForm(html: string): { action: string; confirmToken: string } {
  const action = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(html)?.[1] ?? "";
  const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(html)?.[1] ?? "";
  assert.ok(action, "expected POST form action on review screen");
  assert.ok(confirmToken, "expected confirm_token hidden input on review screen");
  return { action, confirmToken };
}

describe("store-credit zero-due checkout review and idempotent POST confirmation", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("sczerodue", { stockA: 20 });
  });
  after(async () => {
    await w.done();
  });

  test("100% store credit with Stripe configured: 3x GET leaves balance/holds/inventory/orders untouched, POST places once, repeat POST converges", async () => {
    const email = "sc-stripe-review@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email, "sc-stripe");
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, {
      creditAmount: { amount: "50.00", currencyCode: "CAD" },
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

    const app = testApp(w.db, fakeDeps(w.stripe, { statusLinkSecret: SECRET }));
    const { token, key } = made.cart.credentials;
    const stripeBefore = w.stripe.sessions.size;
    const levelBefore = await levelOf(w.db, w.shop.orgId, w.shop.A.id);

    let form = { action: "", confirmToken: "" };
    for (let i = 1; i <= 3; i++) {
      const res = await app.request(`/checkouts/cn/${token}?key=${key}`);
      assert.equal(res.status, 200, `GET #${i} must render review page`);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      const html = await res.text();
      assert.match(html, /Review and place your order/);
      assert.match(html, /Store credit/);
      assert.match(html, /Due today/);
      assert.match(html, /\$0\.00/);
      form = extractReviewForm(html);

      assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 5000n, `store credit untouched on GET #${i}`);
      assert.deepEqual(
        await w.db.select().from(storeCreditHolds).where(and(eq(storeCreditHolds.orgId, w.shop.orgId), eq(storeCreditHolds.customerId, customerId))),
        [],
        `no store credit hold on GET #${i}`,
      );
      const lvl = await levelOf(w.db, w.shop.orgId, w.shop.A.id);
      assert.deepEqual([lvl.reserved, lvl.committed], [levelBefore.reserved, levelBefore.committed], `inventory untouched on GET #${i}`);
      assert.deepEqual(
        await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, made.cart.cart.id))),
        [],
        `no checkout row on GET #${i}`,
      );
      assert.equal(w.stripe.sessions.size, stripeBefore, "zero Stripe sessions on GET");
    }

    const post = () => app.request(form.action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
      body: new URLSearchParams({ confirm_token: form.confirmToken }).toString(),
    });
    const first = await post();
    assert.equal(first.status, 303);
    const location = first.headers.get("location")!;
    assert.match(location, /\/orders\/thanks\?session_id=free_/);
    assert.equal(w.stripe.sessions.size, stripeBefore, "zero Stripe sessions on POST confirm");

    const second = await post();
    assert.equal(second.status, 303);
    assert.equal(second.headers.get("location"), location);

    const sessionId = new URL(location).searchParams.get("session_id")!;
    const matchedOrders = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, sessionId)));
    assert.equal(matchedOrders.length, 1);
    assert.equal(matchedOrders[0].storeCreditMinor, 2500n);
    assert.equal(matchedOrders[0].capturedMinor, 2500n);
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 2500n);
    const lvlAfter = await levelOf(w.db, w.shop.orgId, w.shop.A.id);
    assert.deepEqual([lvlAfter.reserved, lvlAfter.committed], [levelBefore.reserved, levelBefore.committed + 1]);
    const committedHolds = await w.db.select().from(storeCreditHolds).where(and(eq(storeCreditHolds.orgId, w.shop.orgId), eq(storeCreditHolds.customerId, customerId)));
    assert.deepEqual(committedHolds.map((h) => [h.status, h.amountMinor]), [["committed", 2500n]]);
    const debits = await w.db.select().from(storeCreditEntries).where(and(eq(storeCreditEntries.orgId, w.shop.orgId), eq(storeCreditEntries.customerId, customerId), eq(storeCreditEntries.kind, "debit")));
    assert.equal(debits.length, 1);
    assert.equal(debits[0].amountMinor, -2500n);
    assert.deepEqual(await checkInvariants(w.t.pool), []);
  });

  test("gift card + store credit without a payment provider: GET reviews cleanly, balance drift refuses 409 with zero debit, fresh POST settles both tenders", async () => {
    const email = "sc-gc-bare@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email, "sc-gc");
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, {
      creditAmount: { amount: "20.00", currencyCode: "CAD" },
    }, 200);
    const gcCode = "STORE-CRED-COMBO1";
    const issued = await withTx(w.db, (tx) => issueGiftCard(tx, w.shop.orgId, {
      initialMinor: 1000,
      currency: "CAD",
      codeSha256: createHash("sha256").update("STORECREDCOMBO1", "utf8").digest("hex"),
      lastCharacters: "MBO1",
      expiresAt: null,
      note: "combo",
    }, "seed", randomUUIDv7()), { orgId: w.shop.orgId });

    const made = await writeCart({ ...w.shop.ctx, country: "CA" }, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
        giftCardCodes: [gcCode],
        buyerIdentity: { email, countryCode: "CA", customerAccessToken: accessToken, deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
      },
    });
    assert.ok(made.cart);
    await w.db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, made.cart.cart.id)));

    const bare = testApp(w.db, fakeDeps(w.stripe, { stripe: undefined, stripePublishableKey: undefined, statusLinkSecret: SECRET }));
    const { token, key } = made.cart.credentials;

    const review1 = await bare.request(`/checkouts/cn/${token}?key=${key}`);
    assert.equal(review1.status, 200);
    const html1 = await review1.text();
    assert.match(html1, /Gift card ending in MBO1/);
    assert.match(html1, /Store credit/);
    assert.match(html1, /\$0\.00/);
    const form1 = extractReviewForm(html1);
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 2000n);
    assert.equal((await w.db.select().from(giftCards).where(and(eq(giftCards.orgId, w.shop.orgId), eq(giftCards.id, issued.card.id))))[0].balanceMinor, 1000n);

    await w.ok("POST", `/customers/${customerId}/store-credit/debit`, {
      debitAmount: { amount: "10.00", currencyCode: "CAD" },
    }, 200);
    const driftRes = await bare.request(form1.action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
      body: new URLSearchParams({ confirm_token: form1.confirmToken }).toString(),
    });
    assert.equal(driftRes.status, 409);
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 1000n, "store credit must not be debited on drift refusal");
    assert.equal((await w.db.select().from(giftCards).where(and(eq(giftCards.orgId, w.shop.orgId), eq(giftCards.id, issued.card.id))))[0].balanceMinor, 1000n, "gift card must not be debited on drift refusal");

    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, {
      creditAmount: { amount: "10.00", currencyCode: "CAD" },
    }, 200);
    const review2 = await bare.request(`/checkouts/cn/${token}?key=${key}`);
    assert.equal(review2.status, 200);
    const form2 = extractReviewForm(await review2.text());
    const confirm = await bare.request(form2.action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
      body: new URLSearchParams({ confirm_token: form2.confirmToken }).toString(),
    });
    assert.equal(confirm.status, 303);
    const sessionId = new URL(confirm.headers.get("location")!).searchParams.get("session_id")!;
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, sessionId)));
    assert.ok(order);
    assert.equal(order.totalMinor, 2500n);
    assert.equal(order.capturedMinor, 2500n);
    assert.equal(order.storeCreditMinor, 1500n);
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 500n);
    assert.equal((await w.db.select().from(giftCards).where(and(eq(giftCards.orgId, w.shop.orgId), eq(giftCards.id, issued.card.id))))[0].balanceMinor, 0n);
    const txns = await w.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, w.shop.orgId), eq(paymentTransactions.orderId, order.id)));
    assert.deepEqual(
      txns.map((row) => [row.provider, row.kind, row.amountMinor]).sort(),
      [["gift_card", "sale", 1000n], ["store_credit", "sale", 1500n]],
    );
    assert.deepEqual(await checkInvariants(w.t.pool), []);
  });

  test("POST /checkouts/cn/:token/tip with bps=0 on store-credit and gift-card carts renders review without placing an order", async () => {
    const email = "sc-tip-bypass@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email, "sc-tip");
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, {
      creditAmount: { amount: "50.00", currencyCode: "CAD" },
    }, 200);
    const scCart = await writeCart({ ...w.shop.ctx, country: "CA" }, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
        buyerIdentity: { email, countryCode: "CA", customerAccessToken: accessToken, deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
      },
    });
    assert.ok(scCart.cart);
    await w.db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, scCart.cart.cart.id)));

    const gcCode = "TIP-GIFT-CARD-01";
    const gc = await withTx(w.db, (tx) => issueGiftCard(tx, w.shop.orgId, {
      initialMinor: 5000,
      currency: "CAD",
      codeSha256: createHash("sha256").update("TIPGIFTCARD01", "utf8").digest("hex"),
      lastCharacters: "RD01",
      expiresAt: null,
      note: "tip gc",
    }, "seed", randomUUIDv7()), { orgId: w.shop.orgId });
    const gcCart = await writeCart({ ...w.shop.ctx, country: "CA" }, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
        giftCardCodes: [gcCode],
        buyerIdentity: { email: "gc-tip@example.test", countryCode: "CA", deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
      },
    });
    assert.ok(gcCart.cart);

    const app = testApp(w.db, fakeDeps(w.stripe, { statusLinkSecret: SECRET }));
    const ordersBefore = (await w.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId))).length;
    const stripeBefore = w.stripe.sessions.size;
    const levelBefore = await levelOf(w.db, w.shop.orgId, w.shop.A.id);

    for (const cart of [scCart.cart, gcCart.cart]) {
      const tipRes = await app.request(`/checkouts/cn/${cart.credentials.token}/tip?key=${cart.credentials.key}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ bps: "0" }).toString(),
      });
      assert.equal(tipRes.status, 200);
      const html = await tipRes.text();
      assert.match(html, /Review and place your order/);
      extractReviewForm(html);
      assert.deepEqual(
        await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.cart.id))),
        [],
      );
    }

    assert.equal((await w.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId))).length, ordersBefore);
    assert.equal(w.stripe.sessions.size, stripeBefore);
    const levelAfter = await levelOf(w.db, w.shop.orgId, w.shop.A.id);
    assert.deepEqual([levelAfter.reserved, levelAfter.committed], [levelBefore.reserved, levelBefore.committed]);
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 5000n);
    assert.equal((await w.db.select().from(giftCards).where(and(eq(giftCards.orgId, w.shop.orgId), eq(giftCards.id, gc.card.id))))[0].balanceMinor, 5000n);
    assert.deepEqual(await checkInvariants(w.t.pool), []);
  });

  test("landed_cost_account_id set on domestic $0, gift-card, and store-credit carts reviews on GET with zero DB mutations and confirms on POST", async () => {
    const accountId = randomUUID();
    await w.db.insert(landedCostAccounts).values({
      orgId: w.shop.orgId,
      id: accountId,
      landedCostProvider: "zonos",
      accountRef: "zonos-domestic-review-test",
    });
    await w.db.update(locations).set({ address: { countryCode: "CA" } }).where(and(eq(locations.orgId, w.shop.orgId), eq(locations.id, w.shop.locationId)));
    await w.db.update(shops)
      .set({ landedCostProvider: "zonos", landedCostAccountId: accountId })
      .where(eq(shops.orgId, w.shop.orgId));

    try {
      const app = testApp(w.db, fakeDeps(w.stripe, { statusLinkSecret: SECRET }));
      const ordersBefore = (await w.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId))).length;
      const stripeBefore = w.stripe.sessions.size;
      const levelBefore = await levelOf(w.db, w.shop.orgId, w.shop.A.id);

      await w.db.update(shops).set({ flatShippingMinor: 0n }).where(eq(shops.orgId, w.shop.orgId));
      const freeCart = await writeCart({ ...w.shop.ctx, country: "CA" }, {
        kind: "create",
        input: {
          lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
          discountCodes: ["FREE"],
          buyerIdentity: { email: "domestic-free@example.test", countryCode: "CA", deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
        },
      });
      assert.ok(freeCart.cart);
      const freeRes = await app.request(`/checkouts/cn/${freeCart.cart.credentials.token}?key=${freeCart.cart.credentials.key}`);
      assert.equal(freeRes.status, 200);
      extractReviewForm(await freeRes.text());
      assert.deepEqual(
        await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, freeCart.cart.cart.id))),
        [],
      );
      await w.db.update(shops).set({ flatShippingMinor: 500n }).where(eq(shops.orgId, w.shop.orgId));

      const gcCode = "DOMESTIC-LC-GC01";
      const gc = await withTx(w.db, (tx) => issueGiftCard(tx, w.shop.orgId, {
        initialMinor: 5000,
        currency: "CAD",
        codeSha256: createHash("sha256").update("DOMESTICLCGC01", "utf8").digest("hex"),
        lastCharacters: "GC01",
        expiresAt: null,
        note: "domestic landed cost gc",
      }, "seed", randomUUIDv7()), { orgId: w.shop.orgId });
      const gcCart = await writeCart({ ...w.shop.ctx, country: "CA" }, {
        kind: "create",
        input: {
          lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
          giftCardCodes: [gcCode],
          buyerIdentity: { email: "domestic-gc@example.test", countryCode: "CA", deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
        },
      });
      assert.ok(gcCart.cart);
      const gcRes = await app.request(`/checkouts/cn/${gcCart.cart.credentials.token}?key=${gcCart.cart.credentials.key}`);
      assert.equal(gcRes.status, 200);
      extractReviewForm(await gcRes.text());
      assert.deepEqual(
        await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, gcCart.cart.cart.id))),
        [],
      );

      const scEmail = "domestic-sc@example.test";
      const { customerId, accessToken } = await signedInCustomer(w, scEmail, "dom-sc");
      await w.ok("POST", `/customers/${customerId}/store-credit/credit`, {
        creditAmount: { amount: "50.00", currencyCode: "CAD" },
      }, 200);
      const scCart = await writeCart({ ...w.shop.ctx, country: "CA" }, {
        kind: "create",
        input: {
          lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
          buyerIdentity: { email: scEmail, countryCode: "CA", customerAccessToken: accessToken, deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
        },
      });
      assert.ok(scCart.cart);
      await w.db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, scCart.cart.cart.id)));
      const scRes = await app.request(`/checkouts/cn/${scCart.cart.credentials.token}?key=${scCart.cart.credentials.key}`);
      assert.equal(scRes.status, 200);
      const scForm = extractReviewForm(await scRes.text());
      assert.deepEqual(
        await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, scCart.cart.cart.id))),
        [],
      );

      assert.equal((await w.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId))).length, ordersBefore);
      assert.equal(w.stripe.sessions.size, stripeBefore);
      const lvlBeforeConfirm = await levelOf(w.db, w.shop.orgId, w.shop.A.id);
      assert.deepEqual([lvlBeforeConfirm.reserved, lvlBeforeConfirm.committed], [levelBefore.reserved, levelBefore.committed]);
      assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 5000n);
      assert.equal((await w.db.select().from(giftCards).where(and(eq(giftCards.orgId, w.shop.orgId), eq(giftCards.id, gc.card.id))))[0].balanceMinor, 5000n);

      const confirmed = await app.request(scForm.action, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ confirm_token: scForm.confirmToken }).toString(),
      });
      assert.equal(confirmed.status, 303);
      assert.match(confirmed.headers.get("location") ?? "", /\/orders\/thanks\?session_id=free_/);
      assert.equal(w.stripe.sessions.size, stripeBefore);
      assert.equal((await w.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId))).length, ordersBefore + 1);
      assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 2500n);
      assert.deepEqual(await checkInvariants(w.t.pool), []);
    } finally {
      await w.db.update(shops)
        .set({ flatShippingMinor: 500n, landedCostProvider: null, landedCostAccountId: null })
        .where(eq(shops.orgId, w.shop.orgId));
    }
  });

  test("stripe_tax shop with 100% store-credit cart missing buyerEmail refuses on GET before creating checkout, calling Stripe Tax, or bumping cart version", async () => {
    const { customerId, accessToken } = await signedInCustomer(w, "sc-tax-no-email@example.test", "sc-tax-no-email");
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, {
      creditAmount: { amount: "50.00", currencyCode: "CAD" },
    }, 200);
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    try {
      const made = await writeCart({ ...w.shop.ctx, country: "CA" }, {
        kind: "create",
        input: {
          lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
          buyerIdentity: { countryCode: "CA", customerAccessToken: accessToken, deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
        },
      });
      assert.ok(made.cart);
      await w.db.update(carts)
        .set({ useStoreCredit: true, buyerEmail: null })
        .where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, made.cart.cart.id)));
      const [beforeCart] = await w.db.select().from(carts).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, made.cart.cart.id)));
      const taxCallsBefore = w.stripe.taxCalls.length;
      const app = testApp(w.db, fakeDeps(w.stripe, { statusLinkSecret: SECRET }));

      const res = await app.request(`/checkouts/cn/${made.cart.credentials.token}?key=${made.cart.credentials.key}`);
      assert.equal(res.status, 409);
      assert.match(await res.text(), /Add your email to the cart/i);
      assert.equal(w.stripe.taxCalls.length, taxCallsBefore);
      assert.deepEqual(
        await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, made.cart.cart.id))),
        [],
      );
      assert.deepEqual(
        await w.db.select().from(storeCreditHolds).where(and(eq(storeCreditHolds.orgId, w.shop.orgId), eq(storeCreditHolds.customerId, customerId))),
        [],
      );
      const [afterCart] = await w.db.select().from(carts).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, made.cart.cart.id)));
      assert.equal(afterCart.version, beforeCart.version);
      assert.deepEqual(await checkInvariants(w.t.pool), []);
    } finally {
      await w.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, w.shop.orgId));
    }
  });

  test("100% store credit checkout with nonzero preset and custom tips leaves balance untouched on review, charges exact tip on POST, and rejects tampering", async () => {
    const email = "sc-nonzero-tip@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email, "sc-nztip");
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, {
      creditAmount: { amount: "100.00", currencyCode: "CAD" },
    }, 200);
    await w.db.insert(shopSettingsRows).values({
      orgId: w.shop.orgId,
      settings: {
        "checkout.tippingEnabled": "true",
        "checkout.tippingPresets": "500,1000,1500",
        "checkout.tippingCustomEnabled": "true",
        "checkout.tippingMaxBps": "5000",
      },
    }).onConflictDoUpdate({
      target: shopSettingsRows.orgId,
      set: {
        settings: {
          "checkout.tippingEnabled": "true",
          "checkout.tippingPresets": "500,1000,1500",
          "checkout.tippingCustomEnabled": "true",
          "checkout.tippingMaxBps": "5000",
        },
      },
    });
    try {
      const app = testApp(w.db, fakeDeps(w.stripe, { paymentsShop: w.shop.orgId, statusLinkSecret: SECRET }));
      const bare = testApp(w.db, fakeDeps(w.stripe, { paymentsShop: w.shop.orgId, stripe: undefined, stripePublishableKey: undefined, statusLinkSecret: SECRET }));
      const stripeBefore = w.stripe.sessions.size;

      const presetMade = await writeCart({ ...w.shop.ctx, country: "CA" }, {
        kind: "create",
        input: {
          lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
          buyerIdentity: { email, countryCode: "CA", customerAccessToken: accessToken, deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
        },
      });
      assert.ok(presetMade.cart);
      await w.db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, presetMade.cart.cart.id)));

      const reviewRes = await app.request(`/checkouts/cn/${presetMade.cart.credentials.token}/tip?key=${presetMade.cart.credentials.key}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ bps: "1000" }).toString(),
      });
      assert.equal(reviewRes.status, 200);
      const reviewHtml = await reviewRes.text();
      assert.match(reviewHtml, /Review and place your order/);
      assert.match(reviewHtml, /<dt>Tip<\/dt>/);
      const form = extractReviewForm(reviewHtml);
      assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 10000n);
      assert.deepEqual(
        await w.db.select().from(storeCreditHolds).where(and(eq(storeCreditHolds.orgId, w.shop.orgId), eq(storeCreditHolds.customerId, customerId))),
        [],
      );
      assert.deepEqual(
        await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, presetMade.cart.cart.id))),
        [],
      );
      assert.equal(w.stripe.sessions.size, stripeBefore);

      const badBodies: Record<string, string>[] = [
        { confirm_token: form.confirmToken, bps: "500" },
        { confirm_token: form.confirmToken, bps: "0" },
        { confirm_token: form.confirmToken, minor: "400" },
        { confirm_token: `${form.confirmToken.slice(0, -2)}zz` },
      ];
      for (const badBody of badBodies) {
        const res = await app.request(form.action, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
          body: new URLSearchParams(badBody).toString(),
        });
        assert.ok([400, 403, 409].includes(res.status), `expected rejection, got ${res.status}`);
        assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 10000n);
      }

      const submit = () => app.request(form.action, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ confirm_token: form.confirmToken }).toString(),
      });
      const first = await submit();
      assert.equal(first.status, 303);
      const repeat = await submit();
      assert.equal(repeat.status, 303);
      assert.equal(repeat.headers.get("location"), first.headers.get("location"));
      assert.equal(w.stripe.sessions.size, stripeBefore);

      const sessionId = new URL(first.headers.get("location")!).searchParams.get("session_id")!;
      const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, sessionId)));
      assert.equal(order.tipMinor, 200n);
      assert.equal(order.totalMinor, 2700n);
      assert.equal(order.storeCreditMinor, 2700n);
      assert.equal(order.capturedMinor, 2700n);
      assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 7300n);

      const customMade = await writeCart({ ...w.shop.ctx, country: "CA" }, {
        kind: "create",
        input: {
          lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
          buyerIdentity: { email, countryCode: "CA", customerAccessToken: accessToken, deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
        },
      });
      assert.ok(customMade.cart);
      await w.db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, customMade.cart.cart.id)));

      const customReview = await bare.request(`/checkouts/cn/${customMade.cart.credentials.token}/tip?key=${customMade.cart.credentials.key}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ bps: "custom", minor: "350" }).toString(),
      });
      assert.equal(customReview.status, 200);
      assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 7300n);
      const customForm = extractReviewForm(await customReview.text());
      const customConfirm = await bare.request(customForm.action, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ confirm_token: customForm.confirmToken }).toString(),
      });
      assert.equal(customConfirm.status, 303);
      const customSid = new URL(customConfirm.headers.get("location")!).searchParams.get("session_id")!;
      const [customOrder] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, customSid)));
      assert.equal(customOrder.tipMinor, 350n);
      assert.equal(customOrder.totalMinor, 2850n);
      assert.equal(customOrder.storeCreditMinor, 2850n);
      assert.equal(customOrder.capturedMinor, 2850n);
      assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 4450n);
      assert.deepEqual(await checkInvariants(w.t.pool), []);
    } finally {
      await w.db.delete(shopSettingsRows).where(eq(shopSettingsRows.orgId, w.shop.orgId));
    }
  });
});
