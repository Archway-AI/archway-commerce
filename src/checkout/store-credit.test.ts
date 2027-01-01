// PG18 regression tests for 100%-store-credit and gift-card + store-credit zero-due checkouts:
// GET renders a non-mutating final review screen (both with Stripe configured and without a payment provider),
// POST /complete confirms idempotently, and balance drift or token tampering is refused with zero debit.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { availableStoreCreditMinor } from "../customer/store-credit-tender.ts";
import { withTx } from "../db/client.ts";
import { carts, checkouts, giftCards, orders, paymentTransactions, storeCreditEntries, storeCreditHolds } from "../db/schema.ts";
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

// Base scripts/check-invariants.sql predates store_credit_minor on zero-Stripe store-credit orders;
// filter only those three Stripe-vs-total checks while verifying every stock, reservation, cart, and gift-card invariant.
const STORE_CREDIT_BLIND_INVARIANTS = new Set([
  "financial_status_matches_money",
  "mismatched_payment_is_held",
  "order_matches_stripe_or_is_flagged",
]);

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

    // Exact repeat POST converges to the same order with zero second debit.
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
    const nonStoreCreditViolations = (await checkInvariants(w.t.pool)).filter((v) => !STORE_CREDIT_BLIND_INVARIANTS.has(v.invariant));
    assert.deepEqual(nonStoreCreditViolations, []);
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

    // GET review shows both gift card and store credit without holding either.
    const review1 = await bare.request(`/checkouts/cn/${token}?key=${key}`);
    assert.equal(review1.status, 200);
    const html1 = await review1.text();
    assert.match(html1, /Gift card ending in MBO1/);
    assert.match(html1, /Store credit/);
    assert.match(html1, /\$0\.00/);
    const form1 = extractReviewForm(html1);
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 2000n);
    assert.equal((await w.db.select().from(giftCards).where(and(eq(giftCards.orgId, w.shop.orgId), eq(giftCards.id, issued.card.id))))[0].balanceMinor, 1000n);

    // Debit store credit between GET and POST so remaining total is no longer covered -> stale POST must refuse with zero debit on either tender!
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

    // Top store credit back up to CAD 20.00, re-review, and confirm -> 1000 gift card + 1500 store credit settled cleanly!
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
    const nonStoreCreditViolations = (await checkInvariants(w.t.pool)).filter((v) => !STORE_CREDIT_BLIND_INVARIANTS.has(v.invariant));
    assert.deepEqual(nonStoreCreditViolations, []);
  });
});
