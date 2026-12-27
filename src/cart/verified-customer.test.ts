// Customer-only discounts on signed-in carts through the real createApp HTTP/GraphQL, OAuth, and Checkout routes.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import type { CustomerDeps } from "../customer/config.ts";
import { sha256 } from "../customer/crypto.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { ACCESS_TTL_SECONDS } from "../customer/store.ts";
import { Mailbox, REDIRECT, SECRET, newClient, signIn, tokenRequest } from "../customer/test-support.ts";
import { shopNumber } from "../customer/clients.ts";
import type { Client, Clock, CustomerTestApp, Tokens } from "../customer/test-support.ts";
import { withTx } from "../db/client.ts";
import { carts, checkouts, customers, discountCodes, shops } from "../db/schema.ts";
import type { EmailDeps } from "../email/config.ts";
import { gid } from "../format.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

const STOREFRONT_TOKEN_1 = "storefront-token-verified-customer-1";
const STOREFRONT_TOKEN_2 = "storefront-token-verified-customer-2";

const CART_FIELDS = `
  id
  checkoutUrl
  buyerIdentity {
    email
    customer {
      id
      email
      firstName
      lastName
      displayName
      acceptsMarketing
    }
  }
  cost {
    subtotalAmount { amount currencyCode }
    totalAmount { amount currencyCode }
  }
  discountCodes {
    code
    applicable
  }
  discountAllocations {
    __typename
    discountedAmount { amount currencyCode }
    ... on CartCodeDiscountAllocation { code }
    ... on CartAutomaticDiscountAllocation { title }
  }
`;

const CART_CREATE = `
  mutation CartCreate($input: CartInput!) {
    cartCreate(input: $input) {
      cart { ${CART_FIELDS} }
      userErrors { code field message }
      warnings { code message target }
    }
  }
`;

const CART_BUYER_UPDATE = `
  mutation CartBuyerIdentityUpdate($cartId: ID!, $buyerIdentity: CartBuyerIdentityInput!) {
    cartBuyerIdentityUpdate(cartId: $cartId, buyerIdentity: $buyerIdentity) {
      cart { ${CART_FIELDS} }
      userErrors { code field message }
      warnings { code message target }
    }
  }
`;

const CART_QUERY = `
  query Cart($id: ID!) {
    cart(id: $id) { ${CART_FIELDS} }
  }
`;

describe("H5F: customer-only discounts require a verified signed-in customer session", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let shop2: Shop;
  let stripe: FakeStripe;
  let app: Awaited<ReturnType<typeof createApp>>;
  let clock: Clock;
  let mailbox: Mailbox;
  let oauthCtx: CustomerTestApp;
  let client: Client;
  let client2: Client;
  let ada: typeof customers.$inferSelect;
  let adaTokens: Tokens;
  let bobTokens: Tokens;
  let restoreLog: () => void;

  const gql = async (query: string, variables: Record<string, unknown>, storefrontToken = STOREFRONT_TOKEN_1) => {
    const res = await app.request(`/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Shopify-Storefront-Access-Token": storefrontToken,
      },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };

  const cartRowByGid = async (orgId: string, cartId: string) => {
    const match = /^gid:\/\/shopify\/Cart\/([\w-]+)\?key=([\w-]+)$/.exec(cartId);
    assert.ok(match, `unexpected cart gid: ${cartId}`);
    const [row] = await t.db.select().from(carts).where(and(eq(carts.orgId, orgId), eq(carts.token, match[1])));
    assert.ok(row, "cart row must exist");
    return { row, token: match[1], key: match[2] };
  };

  const startCheckoutForCart = async (orgId: string, cartId: string) => {
    const { row, token, key } = await cartRowByGid(orgId, cartId);
    const res = await app.request(`/checkout/${token}?key=${key}`);
    assert.ok(res.status === 200 || res.status === 303, `checkout failed with ${res.status}: ${await res.text()}`);
    const [checkout] = await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.cartId, row.id), eq(checkouts.status, "open")));
    assert.ok(checkout, "open checkout row must exist");
    return checkout;
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("verified_customer");
    shop = await seedShop(t.db, { stockA: 10 });
    shop2 = await seedShop(t.db, { stockA: 10 });
    await t.db.update(shops).set({ storefrontTokenSha256: sha256(STOREFRONT_TOKEN_1) }).where(eq(shops.orgId, shop.orgId));
    await t.db.update(shops).set({ storefrontTokenSha256: sha256(STOREFRONT_TOKEN_2) }).where(eq(shops.orgId, shop2.orgId));

    clock = { now: Date.now() };
    mailbox = new Mailbox();
    stripe = new FakeStripe();
    const email: EmailDeps = {
      from: "Test Shop <shop@archway.test>",
      transport: mailbox,
      allowedRecipients: null,
      publicUrl: "http://archway.test",
      statusLinkSecret: SECRET,
    };
    const customerDeps: CustomerDeps = {
      secret: SECRET,
      problem: undefined,
      email,
      publicUrl: "http://archway.test",
      storefrontUrl: "http://store.test",
      now: () => new Date(clock.now),
    };
    app = await createApp(t.db, fakeDeps(stripe), {
      admin: adminDepsFromEnv({}),
      outbox: outboxDepsFromEnv({}),
      email,
      customer: customerDeps,
    });
    oauthCtx = { app, clock, mailbox, deps: customerDeps };
    client = await newClient(t.db, shop.orgId, [REDIRECT]);
    client2 = await newClient(t.db, shop2.orgId, [REDIRECT]);

    adaTokens = (await signIn(oauthCtx, client, "ada@example.com")).tokens;
    bobTokens = (await signIn(oauthCtx, client, "bob@example.com")).tokens;

    const [adaRow] = await t.db.update(customers)
      .set({ firstName: "Ada", lastName: "Lovelace" })
      .where(and(eq(customers.orgId, shop.orgId), eq(customers.email, "ada@example.com")))
      .returning();
    ada = adaRow;

    await t.db.insert(discountCodes).values([
      {
        orgId: shop.orgId,
        id: randomUUIDv7(),
        code: "VIPCODE",
        method: "code",
        kind: "percentage",
        class: "order",
        percentOff: "20.00",
        customerIds: [ada.id],
        combinesWithOrder: true,
        startsAt: new Date(Date.now() - 60_000),
      },
      {
        orgId: shop.orgId,
        id: randomUUIDv7(),
        code: null,
        title: "VIP Auto",
        method: "automatic",
        kind: "fixed_amount",
        class: "order",
        percentOff: null,
        amountOffMinor: 100n,
        currency: "CAD",
        customerIds: [ada.id],
        combinesWithOrder: true,
        startsAt: new Date(Date.now() - 60_000),
      },
    ]);
  });

  after(async () => {
    restoreLog();
    await t.drop();
  });

  test("PRICE-24 signed-in customer binds cart via cartBuyerIdentityUpdate and gets customer-only code and automatic discounts in cart and checkout; another signed-in customer does not", async () => {
    const created = (await gql(CART_CREATE, {
      input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], discountCodes: ["VIPCODE"] },
    })).cartCreate;
    assert.deepEqual(created.userErrors, []);
    assert.equal(created.cart.buyerIdentity.customer, null);
    assert.deepEqual(created.cart.discountCodes, [{ code: "VIPCODE", applicable: false }]);
    assert.equal(created.cart.cost.totalAmount.amount, "10.0");
    assert.ok(created.warnings.some((w: { code: string; message: string }) => w.code === "DISCOUNT_ELIGIBLE_CUSTOMER_MISSING" && /sign in/i.test(w.message)));

    const bound = (await gql(CART_BUYER_UPDATE, {
      cartId: created.cart.id,
      buyerIdentity: { customerAccessToken: adaTokens.access_token },
    })).cartBuyerIdentityUpdate;
    assert.deepEqual(bound.userErrors, []);
    assert.deepEqual(bound.warnings, []);
    assert.equal(bound.cart.buyerIdentity.customer.id, gid("Customer", ada.legacyId));
    assert.equal(bound.cart.buyerIdentity.customer.email, "ada@example.com");
    assert.equal(bound.cart.buyerIdentity.customer.displayName, "Ada Lovelace");
    assert.deepEqual(bound.cart.discountCodes, [{ code: "VIPCODE", applicable: true }]);
    assert.equal(bound.cart.cost.totalAmount.amount, "7.0");
    assert.ok(bound.cart.discountAllocations.some((a: any) => a.__typename === "CartCodeDiscountAllocation" && a.code === "VIPCODE" && a.discountedAmount.amount === "2.0"));
    assert.ok(bound.cart.discountAllocations.some((a: any) => a.__typename === "CartAutomaticDiscountAllocation" && a.title === "VIP Auto" && a.discountedAmount.amount === "1.0"));

    const adaCheckout = await startCheckoutForCart(shop.orgId, bound.cart.id);
    assert.equal(adaCheckout.subtotalMinor, 1000n);
    assert.equal(adaCheckout.discountMinor, 300n);
    assert.deepEqual(adaCheckout.discountCodes, ["VIPCODE"]);

    const bobCreated = (await gql(CART_CREATE, {
      input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], discountCodes: ["VIPCODE"] },
    })).cartCreate;
    const bobBound = (await gql(CART_BUYER_UPDATE, {
      cartId: bobCreated.cart.id,
      buyerIdentity: { customerAccessToken: bobTokens.access_token },
    })).cartBuyerIdentityUpdate;
    assert.deepEqual(bobBound.userErrors, []);
    assert.equal(bobBound.cart.buyerIdentity.customer.email, "bob@example.com");
    assert.deepEqual(bobBound.cart.discountCodes, [{ code: "VIPCODE", applicable: false }]);
    assert.ok(bobBound.warnings.some((w: { code: string }) => w.code === "DISCOUNT_CUSTOMER_NOT_ELIGIBLE"));
    assert.equal(bobBound.cart.cost.totalAmount.amount, "10.0");

    const bobCheckout = await startCheckoutForCart(shop.orgId, bobBound.cart.id);
    assert.equal(bobCheckout.discountMinor, 0n);
    assert.deepEqual(bobCheckout.discountCodes, []);
  });

  test("guest typing the eligible customer's email in cartCreate or cartBuyerIdentityUpdate never binds verifiedCustomerId or grants customer-only discounts", async () => {
    const viaCreate = (await gql(CART_CREATE, {
      input: {
        lines: [{ merchandiseId: shop.B.gid, quantity: 1 }],
        discountCodes: ["VIPCODE"],
        buyerIdentity: { email: "ada@example.com" },
      },
    })).cartCreate;
    assert.deepEqual(viaCreate.userErrors, []);
    assert.equal(viaCreate.cart.buyerIdentity.email, "ada@example.com");
    assert.equal(viaCreate.cart.buyerIdentity.customer, null);
    assert.deepEqual(viaCreate.cart.discountCodes, [{ code: "VIPCODE", applicable: false }]);
    assert.equal(viaCreate.cart.cost.totalAmount.amount, "10.0");
    const createRow = (await cartRowByGid(shop.orgId, viaCreate.cart.id)).row;
    assert.equal(createRow.verifiedCustomerId, null);
    assert.equal(createRow.verifiedSessionId, null);
    const createCheckout = await startCheckoutForCart(shop.orgId, viaCreate.cart.id);
    assert.equal(createCheckout.discountMinor, 0n);
    assert.deepEqual(createCheckout.discountCodes, []);

    const bare = (await gql(CART_CREATE, {
      input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], discountCodes: ["VIPCODE"] },
    })).cartCreate;
    const viaUpdate = (await gql(CART_BUYER_UPDATE, {
      cartId: bare.cart.id,
      buyerIdentity: { email: "ada@example.com" },
    })).cartBuyerIdentityUpdate;
    assert.deepEqual(viaUpdate.userErrors, []);
    assert.equal(viaUpdate.cart.buyerIdentity.email, "ada@example.com");
    assert.equal(viaUpdate.cart.buyerIdentity.customer, null);
    assert.deepEqual(viaUpdate.cart.discountCodes, [{ code: "VIPCODE", applicable: false }]);
    assert.equal(viaUpdate.cart.cost.totalAmount.amount, "10.0");
    const updateRow = (await cartRowByGid(shop.orgId, viaUpdate.cart.id)).row;
    assert.equal(updateRow.verifiedCustomerId, null);
    assert.equal(updateRow.verifiedSessionId, null);
    const updateCheckout = await startCheckoutForCart(shop.orgId, viaUpdate.cart.id);
    assert.equal(updateCheckout.discountMinor, 0n);
    assert.deepEqual(updateCheckout.discountCodes, []);
  });

  test("removing personal data detaches the account and reprices without its discounts", async () => {
    const created = (await gql(CART_CREATE, { input: {
      lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], discountCodes: ["VIPCODE"],
      buyerIdentity: { customerAccessToken: adaTokens.access_token },
    } })).cartCreate;
    assert.equal(created.cart.cost.totalAmount.amount, "7.0");
    const id = created.cart.id;
    const cleared = (await gql(`mutation($id: ID!) {
      cartRemovePersonalData(cartId: $id) {
        cart { buyerIdentity { email customer { id } } cost { totalAmount { amount } } } userErrors { message }
      }
    }`, { id })).cartRemovePersonalData;
    assert.deepEqual(cleared.userErrors, []);
    assert.deepEqual(cleared.cart.buyerIdentity, { email: null, customer: null });
    assert.equal(cleared.cart.cost.totalAmount.amount, "10.0");
    const { row } = await cartRowByGid(shop.orgId, id);
    assert.equal(row.verifiedCustomerId, null);
    assert.equal(row.verifiedSessionId, null);
    assert.equal(row.emailHolderId, null);
  });

  test("clearing customerAccessToken with null or empty string clears verifiedCustomerId and removes customer-only discounts in cart and checkout", async () => {
    for (const clearValue of [null, ""]) {
      const created = (await gql(CART_CREATE, {
        input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], discountCodes: ["VIPCODE"] },
      })).cartCreate;
      const bound = (await gql(CART_BUYER_UPDATE, {
        cartId: created.cart.id,
        buyerIdentity: { customerAccessToken: adaTokens.access_token },
      })).cartBuyerIdentityUpdate;
      assert.equal(bound.cart.cost.totalAmount.amount, "7.0");
      assert.equal(bound.cart.buyerIdentity.customer.email, "ada@example.com");

      const cleared = (await gql(CART_BUYER_UPDATE, {
        cartId: created.cart.id,
        buyerIdentity: { customerAccessToken: clearValue },
      })).cartBuyerIdentityUpdate;
      assert.deepEqual(cleared.userErrors, []);
      assert.equal(cleared.cart.buyerIdentity.customer, null);
      assert.deepEqual(cleared.cart.discountCodes, [{ code: "VIPCODE", applicable: false }]);
      assert.equal(cleared.cart.cost.totalAmount.amount, "10.0");

      const row = (await cartRowByGid(shop.orgId, created.cart.id)).row;
      assert.equal(row.verifiedCustomerId, null);
      assert.equal(row.verifiedSessionId, null);

      const checkout = await startCheckoutForCart(shop.orgId, created.cart.id);
      assert.equal(checkout.discountMinor, 0n);
      assert.deepEqual(checkout.discountCodes, []);
    }
  });

  test("signing out via OAuth logout revokes the session, unbinds the cart, and removes customer-only discounts on cart read and checkout", async () => {
    const session = (await signIn(oauthCtx, client, "ada@example.com")).tokens;
    const created = (await gql(CART_CREATE, {
      input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], discountCodes: ["VIPCODE"] },
    })).cartCreate;
    const bound = (await gql(CART_BUYER_UPDATE, {
      cartId: created.cart.id,
      buyerIdentity: { customerAccessToken: session.access_token },
    })).cartBuyerIdentityUpdate;
    assert.equal(bound.cart.cost.totalAmount.amount, "7.0");
    assert.equal((await startCheckoutForCart(shop.orgId, created.cart.id)).discountMinor, 300n);

    const bill = await gql(`mutation($id: ID!) {
      cartBillingAddressUpdate(cartId: $id, billingAddress: { country: "CA", address1: "12 Private St" }) {
        userErrors { field message }
      }
    }`, { id: created.cart.id });
    assert.deepEqual(bill.cartBillingAddressUpdate.userErrors, []);
    assert.equal((await cartRowByGid(shop.orgId, created.cart.id)).row.billingAddress?.address1, "12 Private St");
    const logout = await app.request(`/authentication/${shopNumber(shop.orgId)}/logout?id_token_hint=${encodeURIComponent(session.id_token)}`);
    assert.equal(logout.status, 200);

    const row = (await cartRowByGid(shop.orgId, created.cart.id)).row;
    assert.equal(row.billingAddress, null);
    assert.equal(row.verifiedCustomerId, null);
    assert.equal(row.verifiedSessionId, null);

    const readAfter = (await gql(CART_QUERY, { id: created.cart.id })).cart;
    assert.equal(readAfter.buyerIdentity.customer, null);
    assert.deepEqual(readAfter.discountCodes, [{ code: "VIPCODE", applicable: false }]);
    assert.equal(readAfter.cost.totalAmount.amount, "10.0");

    const checkoutAfter = await startCheckoutForCart(shop.orgId, created.cart.id);
    assert.equal(checkoutAfter.discountMinor, 0n);
    assert.deepEqual(checkoutAfter.discountCodes, []);
  });

  test("a customer access token from another shop is refused with INVALID and leaves the cart unbound", async () => {
    const otherShopTokens = (await signIn(oauthCtx, client2, "ada@example.com")).tokens;

    const created = (await gql(CART_CREATE, {
      input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], discountCodes: ["VIPCODE"] },
    })).cartCreate;
    const rejectedUpdate = (await gql(CART_BUYER_UPDATE, {
      cartId: created.cart.id,
      buyerIdentity: { customerAccessToken: otherShopTokens.access_token },
    })).cartBuyerIdentityUpdate;
    assert.equal(rejectedUpdate.cart, null);
    assert.equal(rejectedUpdate.userErrors.length, 1);
    assert.equal(rejectedUpdate.userErrors[0].code, "INVALID");
    assert.deepEqual(rejectedUpdate.userErrors[0].field, ["buyerIdentity", "customerAccessToken"]);

    const row = (await cartRowByGid(shop.orgId, created.cart.id)).row;
    assert.equal(row.verifiedCustomerId, null);
    assert.equal(row.verifiedSessionId, null);

    const beforeCount = (await t.db.select().from(carts).where(eq(carts.orgId, shop.orgId))).length;
    const rejectedCreate = (await gql(CART_CREATE, {
      input: {
        lines: [{ merchandiseId: shop.B.gid, quantity: 1 }],
        discountCodes: ["VIPCODE"],
        buyerIdentity: { customerAccessToken: otherShopTokens.access_token },
      },
    })).cartCreate;
    assert.equal(rejectedCreate.cart, null);
    assert.equal(rejectedCreate.userErrors[0].code, "INVALID");
    assert.deepEqual(rejectedCreate.userErrors[0].field, ["input", "buyerIdentity", "customerAccessToken"]);
    assert.equal((await t.db.select().from(carts).where(eq(carts.orgId, shop.orgId))).length, beforeCount);
  });

  test("stale customer access tokens are refused: revoked after logout, rotated after refresh, and expired past ACCESS_TTL_SECONDS", async () => {
    // (a) Revoked after sign-out.
    const revoked = (await signIn(oauthCtx, client, "ada@example.com")).tokens;
    const logout = await app.request(`/authentication/${shopNumber(shop.orgId)}/logout?id_token_hint=${encodeURIComponent(revoked.id_token)}`);
    assert.equal(logout.status, 200);
    const cartA = (await gql(CART_CREATE, {
      input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], discountCodes: ["VIPCODE"] },
    })).cartCreate;
    const resA = (await gql(CART_BUYER_UPDATE, {
      cartId: cartA.cart.id,
      buyerIdentity: { customerAccessToken: revoked.access_token },
    })).cartBuyerIdentityUpdate;
    assert.equal(resA.cart, null);
    assert.equal(resA.userErrors[0].code, "INVALID");
    assert.deepEqual(resA.userErrors[0].field, ["buyerIdentity", "customerAccessToken"]);
    assert.equal((await cartRowByGid(shop.orgId, cartA.cart.id)).row.verifiedCustomerId, null);

    // (b) Rotated-out access token after refresh_token grant; refreshed token works and already-bound cart stays bound.
    const initial = (await signIn(oauthCtx, client, "ada@example.com")).tokens;
    const alreadyBound = (await gql(CART_CREATE, {
      input: {
        lines: [{ merchandiseId: shop.B.gid, quantity: 1 }],
        discountCodes: ["VIPCODE"],
        buyerIdentity: { customerAccessToken: initial.access_token },
      },
    })).cartCreate;
    assert.equal(alreadyBound.cart.cost.totalAmount.amount, "7.0");

    const refreshRes = await tokenRequest(oauthCtx, client, {
      grant_type: "refresh_token",
      refresh_token: initial.refresh_token,
    });
    assert.equal(refreshRes.status, 200);
    const refreshed = (await refreshRes.json()) as { access_token: string; refresh_token: string };

    const cartB = (await gql(CART_CREATE, {
      input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], discountCodes: ["VIPCODE"] },
    })).cartCreate;
    const resRotated = (await gql(CART_BUYER_UPDATE, {
      cartId: cartB.cart.id,
      buyerIdentity: { customerAccessToken: initial.access_token },
    })).cartBuyerIdentityUpdate;
    assert.equal(resRotated.cart, null);
    assert.equal(resRotated.userErrors[0].code, "INVALID");
    assert.equal((await cartRowByGid(shop.orgId, cartB.cart.id)).row.verifiedCustomerId, null);

    const resRefreshed = (await gql(CART_BUYER_UPDATE, {
      cartId: cartB.cart.id,
      buyerIdentity: { customerAccessToken: refreshed.access_token },
    })).cartBuyerIdentityUpdate;
    assert.deepEqual(resRefreshed.userErrors, []);
    assert.equal(resRefreshed.cart.cost.totalAmount.amount, "7.0");
    assert.equal(resRefreshed.cart.buyerIdentity.customer.email, "ada@example.com");

    const boundRead = (await gql(CART_QUERY, { id: alreadyBound.cart.id })).cart;
    assert.equal(boundRead.cost.totalAmount.amount, "7.0");
    assert.equal(boundRead.buyerIdentity.customer.email, "ada@example.com");
    assert.equal((await startCheckoutForCart(shop.orgId, alreadyBound.cart.id)).discountMinor, 300n);

    // (c) Expired access token past ACCESS_TTL_SECONDS.
    clock.now += (ACCESS_TTL_SECONDS + 1) * 1000;
    const cartC = (await gql(CART_CREATE, {
      input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], discountCodes: ["VIPCODE"] },
    })).cartCreate;
    const resExpired = (await gql(CART_BUYER_UPDATE, {
      cartId: cartC.cart.id,
      buyerIdentity: { customerAccessToken: refreshed.access_token },
    })).cartBuyerIdentityUpdate;
    assert.equal(resExpired.cart, null);
    assert.equal(resExpired.userErrors[0].code, "INVALID");
    assert.deepEqual(resExpired.userErrors[0].field, ["buyerIdentity", "customerAccessToken"]);
    assert.equal((await cartRowByGid(shop.orgId, cartC.cart.id)).row.verifiedCustomerId, null);
  });

  test("cartCreate binds buyerIdentity.customerAccessToken and customer erasure clears verified customer binding on carts", async () => {
    const eraseTokens = (await signIn(oauthCtx, client, "erase@example.com")).tokens;
    const [eraseCustomer] = await t.db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.email, "erase@example.com")));
    assert.ok(eraseCustomer);

    await t.db.insert(discountCodes).values({
      orgId: shop.orgId,
      id: randomUUIDv7(),
      code: "ERASEVIP",
      method: "code",
      kind: "percentage",
      class: "order",
      percentOff: "25.00",
      customerIds: [eraseCustomer.id],
      startsAt: new Date(Date.now() - 60_000),
    });

    const created = (await gql(CART_CREATE, {
      input: {
        lines: [{ merchandiseId: shop.B.gid, quantity: 1 }],
        discountCodes: ["ERASEVIP"],
        buyerIdentity: { customerAccessToken: eraseTokens.access_token },
      },
    })).cartCreate;
    assert.deepEqual(created.userErrors, []);
    assert.equal(created.cart.buyerIdentity.customer.email, "erase@example.com");
    assert.deepEqual(created.cart.discountCodes, [{ code: "ERASEVIP", applicable: true }]);
    assert.equal(created.cart.cost.totalAmount.amount, "7.5");

    const beforeRow = (await cartRowByGid(shop.orgId, created.cart.id)).row;
    assert.equal(beforeRow.verifiedCustomerId, eraseCustomer.id);
    assert.ok(beforeRow.verifiedSessionId);

    await withTx(t.db, (tx) => redactCustomer(tx, shop.orgId, eraseCustomer.id, { by: "test", reason: "erasure" }, true, new Date(clock.now)));

    const afterRow = (await cartRowByGid(shop.orgId, created.cart.id)).row;
    assert.equal(afterRow.verifiedCustomerId, null);
    assert.equal(afterRow.verifiedSessionId, null);

    const readAfter = (await gql(CART_QUERY, { id: created.cart.id })).cart;
    assert.equal(readAfter.buyerIdentity.customer, null);
    assert.deepEqual(readAfter.discountCodes, [{ code: "ERASEVIP", applicable: false }]);
    assert.equal(readAfter.cost.totalAmount.amount, "10.0");

    const checkoutAfter = await startCheckoutForCart(shop.orgId, created.cart.id);
    assert.equal(checkoutAfter.discountMinor, 0n);
    assert.deepEqual(checkoutAfter.discountCodes, []);
  });
});
