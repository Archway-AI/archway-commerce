import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { fakeDeps, FakeStripe, levelOf, newCart, seedShop, setTestOnHand, testDatabase, usedCount, type Shop } from "../checkout/test-support.ts";
import { carts, checkouts, customerAccountSettings, discountCodes, orders, outbox, shops, variants } from "../db/schema.ts";
import { createApp } from "../server.ts";
import { cartGid, writeCart } from "./cart.ts";

describe("Storefront free checkout", () => {
  let fixture: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let api: Awaited<ReturnType<typeof createApp>>;
  const stripe = new FakeStripe();
  const email = "guest@example.com";
  const billing = { country: "Canada", province: "ON", city: "Toronto", address1: "10 Billing Road", lastName: "Guest", zip: "M5V 1A1" };
  const amount = { amount: "0.00", currencyCode: "CAD" };
  const payment = { amount, freePaymentMethod: { billingAddress: billing } };
  const token = "completion-test";
  const other = "completion-other";
  const digest = (key: string) => createHash("sha256").update(key).digest("hex");
  before(async () => {
    fixture = await testDatabase("cart_completion");
    shop = await seedShop(fixture.db);
    for (const [s, key] of [[shop, token], [await seedShop(fixture.db), other]] as const) {
      await fixture.db.update(shops).set({ storefrontTokenSha256: digest(key) }).where(eq(shops.orgId, s.orgId));
    }
    await fixture.db.update(variants).set({ requiresShipping: false }).where(and(eq(variants.orgId, shop.orgId), eq(variants.id, shop.B.id)));
    api = await createApp(fixture.db, fakeDeps(stripe));
  });
  after(() => fixture.drop());
  const make = (codes = ["FREE"], buyer = email, variant = shop.B) =>
    newCart(shop, [{ variant, quantity: 1 }], codes, buyer);
  const checkoutRows = (id: string) => fixture.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.cartId, id)));
  const saved = async (id: string) => (await fixture.db.select().from(carts).where(and(eq(carts.orgId, shop.orgId), eq(carts.id, id))))[0];
  async function request(query: string, variables: object, key = token) {
    const response = await api.request("/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": key },
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json() as { data: { answer: any }; errors?: unknown };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data.answer;
  }
  const pay = (id: string, input: object = payment, key = token) => request(`mutation($id: ID!, $input: CartPaymentInput!) {
    answer: cartPaymentUpdate(cartId: $id, payment: $input) {
      userErrors { field code message } warnings { code } cart { id cost { totalAmount { amount currencyCode } } }
    }
  }`, { id, input }, key);
  const prepare = (id: string, key = token) => request(`mutation($id: ID!) {
    answer: cartPrepareForCompletion(cartId: $id) {
      userErrors { field code message }
      result { __typename ... on CartStatusReady { cart { id totalQuantity } } ... on CartStatusNotReady { cart { id } errors { code message } } }
    }
  }`, { id }, key);
  const submit = (id: string, attempt = "a", key = token) => request(`mutation($id: ID!, $attempt: String!) {
    answer: cartSubmitForCompletion(cartId: $id, attemptToken: $attempt) {
      userErrors { field code message }
      result { __typename ... on SubmitSuccess { attemptId redirectUrl } ... on SubmitAlreadyAccepted { attemptId }
        ... on SubmitFailed { checkoutUrl errors { code message } } }
    }
  }`, { id, attempt }, key);
  const lookup = (id: string, key = token) => request(`query($id: String!) {
    answer: cartCompletionAttempt(attemptId: $id) {
      __typename ... on CartCompletionSuccess { id orderId orderUrl completedAt }
    }
  }`, { id }, key);

  test("one checkout, order, discount use and stock commitment across simultaneous submissions and retries", async () => {
    const { db } = fixture;
    const { orgId, B } = shop;
    const cart = await make();
    const id = cartGid(cart);
    const stock = await levelOf(db, orgId, B.id);
    assert.equal((await prepare(id)).result.errors[0].code, "PAYMENTS_METHOD_REQUIRED");
    const selected = await pay(id);
    assert.deepEqual(selected.userErrors, []);
    assert.deepEqual(selected.cart.cost.totalAmount, { amount: "0.0", currencyCode: "CAD" });
    assert.deepEqual((await prepare(id)).result, { __typename: "CartStatusReady", cart: { id, totalQuantity: 1 } });
    assert.equal((await checkoutRows(cart.id)).length, 0);
    assert.equal(await usedCount(db, orgId, "FREE"), 0);
    assert.equal((await levelOf(db, orgId, B.id)).reserved, stock.reserved);
    const attempts = await Promise.all([submit(id), submit(id), submit(id)]);
    const success = attempts.find(a => a.result?.__typename === "SubmitSuccess");
    assert.ok(success, JSON.stringify(attempts));
    const { attemptId, redirectUrl } = success.result;
    assert.match(attemptId, /^[a-f0-9]{64}$/);
    assert.equal(attempts.filter(a => a.result.__typename === "SubmitAlreadyAccepted").length, 2);
    for (const attempt of [...attempts, await submit(id)]) assert.equal(attempt.result.attemptId, attemptId);
    assert.equal((await submit(id, "another-attempt")).result, null);
    const row = await saved(cart.id);
    assert.equal(row.completionAttemptSha256, digest(attemptId));
    assert.equal(row.status, "completed");
    const [checkout, ...extra] = await checkoutRows(cart.id);
    assert.equal(extra.length, 0);
    const [order, ...duplicates] = await db.select().from(orders).where(eq(orders.orgId, orgId));
    assert.equal(duplicates.length, 0);
    assert.equal(order.checkoutId, checkout.id);
    assert.equal(order.totalMinor, 0n);
    assert.equal(order.financialStatus, "paid");
    assert.equal(order.billingAddress?.address1, billing.address1);
    assert.equal(order.shippingAddress, null);
    assert.equal(order.email, email);
    assert.equal(await usedCount(db, orgId, "FREE"), 1);
    const after = await levelOf(db, orgId, B.id);
    assert.equal(after.committed, stock.committed + 1);
    assert.equal(after.reserved, stock.reserved);
    const events = await db.select({ topic: outbox.topic }).from(outbox).where(eq(outbox.orgId, orgId));
    for (const topic of ["orders/create", "orders/paid"]) assert.equal(events.filter(event => event.topic === topic).length, 1);
    assert.equal(stripe.sessions.size, 0);
    const attempt = await lookup(attemptId);
    assert.equal(attempt.__typename, "CartCompletionSuccess");
    assert.equal(attempt.id, attemptId);
    assert.equal(attempt.orderId, "gid://shopify/Order/" + order.legacyId);
    assert.equal(attempt.orderUrl, redirectUrl);
    assert.match(attempt.completedAt, /Z$/);
    assert.equal((await api.request(redirectUrl)).status, 200);
    for (const bad of ["a", id, checkout.id, order.id, "a".repeat(64)]) assert.equal(await lookup(bad), null);
    assert.equal(await lookup(attemptId, other), null);
    assert.equal((await submit(id, "a", other)).result, null);
    await db.update(orders).set({ statusLinkEpoch: 1 }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
    assert.equal(await lookup(attemptId), null);
  });

  test("refuses unowned carts, invalid billing and amounts, and unsupported payment methods without changing the cart", async () => {
    const cart = await make();
    const id = cartGid(cart);
    const original = await saved(cart.id);
    for (const [bad, key] of [[id.split("?")[0], token], [id + "x", token], [id, other]]) {
      for (const response of [await prepare(bad, key), await submit(bad, "a", key), await pay(bad, payment, key)]) {
        assert.deepEqual(response.userErrors[0].field, ["cartId"]);
      }
    }
    for (const changed of [{ amount: { ...amount, amount: "0.01" } }, { amount: { ...amount, currencyCode: "USD" } },
      { freePaymentMethod: null }, { directPaymentMethod: { billingAddress: billing, sessionId: "synthetic" } }]) {
      const failed = await pay(id, { ...payment, ...changed });
      assert.equal(failed.cart, null);
      assert.equal(failed.userErrors[0].field[0], "payment");
    }
    const incomplete = await pay(id, { amount, freePaymentMethod: { billingAddress: { country: "CA" } } });
    assert.deepEqual(incomplete.userErrors[0].field, ["payment", "freePaymentMethod", "billingAddress", "address1"]);
    const invalid = await pay(id, { amount, freePaymentMethod: { billingAddress: { ...billing, country: "ZZ" } } });
    assert.deepEqual(invalid.userErrors[0].field, ["payment", "freePaymentMethod", "billingAddress", "country"]);
    assert.deepEqual((await submit(id, "  ")).userErrors[0].field, ["attemptToken"]);
    assert.deepEqual(await saved(cart.id), original);
    for (const rejected of [await make([]), await make(["FREE"], email, shop.A)]) {
      const key = cartGid(rejected);
      assert.equal((await pay(key)).userErrors[0].code, "PAYMENT_METHOD_NOT_APPLICABLE");
      const failure = (await submit(key)).result;
      assert.equal(failure.__typename, "SubmitFailed");
      assert.ok(failure.checkoutUrl.includes(rejected.token));
      assert.equal((await checkoutRows(rejected.id)).length, 0);
    }
    assert.equal(stripe.sessions.size, 0);
  });

  test("checkout honours payment shop and required account restrictions even with the real cart key", async () => {
    const { db } = fixture;
    const cart = await make();
    const id = cartGid(cart);
    const original = api;
    try {
      const another = await seedShop(db);
      api = await createApp(db, fakeDeps(stripe, { paymentsShop: another.orgId }));
      for (const denied of [await pay(id), await prepare(id), await submit(id)]) {
        assert.deepEqual(denied.userErrors[0].field, ["cartId"]);
      }
      assert.equal((await saved(cart.id)).freePaymentVersion, null);
    } finally {
      api = original;
    }
    assert.deepEqual((await pay(id)).userErrors, []);
    const orgId = shop.orgId;
    await db.insert(customerAccountSettings).values({ orgId, accounts: "REQUIRED" })
      .onConflictDoUpdate({ target: customerAccountSettings.orgId, set: { accounts: "REQUIRED" } });
    try {
      assert.equal((await prepare(id)).result.errors[0].code, "REDIRECT_TO_CHECKOUT_REQUIRED");
      assert.equal((await submit(id)).result.errors[0].code, "REDIRECT_TO_CHECKOUT_REQUIRED");
      assert.equal((await checkoutRows(cart.id)).length, 0);
    } finally {
      await db.update(customerAccountSettings).set({ accounts: "OPTIONAL" }).where(eq(customerAccountSettings.orgId, orgId));
    }
  });

  test("a timeout on the last write rolls back checkout, order, outbox, discount and stock together, then the same token can retry", async () => {
    const { db } = fixture;
    const { orgId, B } = shop;
    const cart = await make(["FREE"], "timeout@example.com");
    const id = cartGid(cart);
    assert.deepEqual((await pay(id)).userErrors, []);
    // A sequence advances even if the transaction aborts. Only the first submission times out.
    await fixture.pool.query(`create sequence base.attempt_timeout;
      create function base.timeout_once() returns trigger language plpgsql as $$
      begin
        if nextval('base.attempt_timeout') = 1 then raise exception 'timeout' using errcode = '57014'; end if;
        return new;
      end $$;
      create trigger receipt_timeout before update of completion_attempt_sha256 on base.cm__carts
        for each row when (new.buyer_email = 'timeout@example.com') execute function base.timeout_once();`);
    const effects = async () => ({
      stock: await levelOf(db, orgId, B.id),
      uses: await usedCount(db, orgId, "FREE"),
      orders: await db.select({ id: orders.id }).from(orders).where(eq(orders.orgId, orgId)).orderBy(orders.id),
      outbox: await db.select({ id: outbox.id }).from(outbox).where(eq(outbox.orgId, orgId)).orderBy(outbox.id),
      cart: await saved(cart.id),
      checkouts: await checkoutRows(cart.id),
    });
    const before = await effects();
    const failure = (await submit(id)).result;
    assert.equal(failure.__typename, "SubmitFailed");
    assert.equal(failure.errors[0].code, "ERROR");
    assert.deepEqual(await effects(), before);
    const retry = (await submit(id)).result;
    assert.equal(retry.__typename, "SubmitSuccess");
    assert.equal((await lookup(retry.attemptId)).orderUrl, retry.redirectUrl);
    assert.equal((await submit(id)).result.__typename, "SubmitAlreadyAccepted");
    assert.equal((await effects()).uses, before.uses + 1);
    assert.equal((await effects()).orders.length, before.orders.length + 1);
    assert.equal(stripe.sessions.size, 0);
  });

  test("a registered shop needs no gateway for a free product and an expired selection places no order", async () => {
    await fixture.pool.query(`insert into base.cm__payment_accounts (org_id,payment_provider,id,merchant_ref,live)
      values ($1,'stripe',$2,'acct_free_test',false)`, [shop.orgId, randomUUID()]);
    const { db } = fixture;
    const { orgId, A } = shop;
    await db.update(variants).set({ priceMinor: 0n, requiresShipping: false }).where(and(eq(variants.orgId, orgId), eq(variants.id, A.id)));
    const expiring = await make([], email, A);
    assert.deepEqual((await pay(cartGid(expiring))).userErrors, []);
    await db.update(carts).set({ expiresAt: new Date(Date.now() - 1000) }).where(and(eq(carts.orgId, orgId), eq(carts.id, expiring.id)));
    assert.equal((await prepare(cartGid(expiring))).result, null);
    assert.equal((await submit(cartGid(expiring))).result, null);
    assert.equal((await checkoutRows(expiring.id)).length, 0);
    const cart = await make([], email, A);
    const id = cartGid(cart);
    assert.deepEqual((await pay(id)).userErrors, []);
    assert.equal((await prepare(id)).result.__typename, "CartStatusReady");
    const placed = (await submit(id)).result;
    assert.equal(placed.__typename, "SubmitSuccess");
    assert.equal((await lookup(placed.attemptId)).orderUrl, placed.redirectUrl);
    const [free] = await checkoutRows(cart.id);
    assert.deepEqual([free.paymentProvider, free.providerAccountId, free.merchantAccountId], [null, null, null]);
    assert.equal(stripe.sessions.size, 0);
  });

  test("buyer, version, availability and total are rechecked before placing the order", async () => {
    const { db } = fixture;
    const { orgId, B, locationId } = shop;
    for (const [buyer, code] of [["", "BUYER_IDENTITY_EMAIL_REQUIRED"], ["invalid", "BUYER_IDENTITY_EMAIL_IS_INVALID"]]) {
      const id = cartGid(await make(["FREE"], buyer));
      assert.equal((await prepare(id)).result.errors[0].code, code);
      assert.equal((await submit(id)).result.errors[0].code, code);
    }
    const cart = await make();
    const id = cartGid(cart);
    const uses = await usedCount(db, orgId, "FREE");
    assert.deepEqual((await pay(id)).userErrors, []);
    await writeCart(shop.ctx, { kind: "note", note: "Changed" }, id);
    assert.equal((await submit(id)).result.errors[0].code, "PAYMENTS_METHOD_REQUIRED");
    assert.deepEqual((await pay(id)).userErrors, []);
    const before = await levelOf(db, orgId, B.id);
    await setTestOnHand(db, orgId, B.id, locationId, before.committed);
    assert.equal((await prepare(id)).result.errors[0].code, "MERCHANDISE_OUT_OF_STOCK");
    assert.equal((await submit(id)).result.errors[0].code, "MERCHANDISE_OUT_OF_STOCK");
    await setTestOnHand(db, orgId, B.id, locationId, before.onHand);
    assert.equal((await prepare(id)).result.__typename, "CartStatusReady");
    await db.update(discountCodes).set({ percentOff: "50.00" }).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.code, "FREE")));
    assert.equal((await submit(id)).result.errors[0].code, "REDIRECT_TO_CHECKOUT_REQUIRED");
    assert.equal((await checkoutRows(cart.id)).length, 0);
    assert.equal((await saved(cart.id)).status, "open");
    assert.equal(await usedCount(db, orgId, "FREE"), uses);
    assert.equal((await levelOf(db, orgId, B.id)).committed, before.committed);
    assert.equal(stripe.sessions.size, 0);
  });
});
