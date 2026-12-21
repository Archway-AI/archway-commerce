// Two shops in one database. Shop A holds a cart, a checkout, an order, a customer and events; shop B overlaps A on handles, SKU-like ids,
// order numbers, discount codes and the customer's email. Everything B does through the real routes leaves A unchanged, and nothing of A
// appears in an answer B receives. docs/multi-shop.md says why this matters; this file is the proof that stays in CI.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { checkInvariants } from "../checkout/invariants.ts";
import { beginCheckout, deliver, FakeStripe, newCart, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { customers, govRequests, orders, products, shops, shopSettingsRows, shopSecrets, variants } from "../db/schema.ts";
import { Mailbox, newClient, query as customerQuery, signIn } from "../customer/test-support.ts";
import type { CustomerTestApp } from "../customer/test-support.ts";
import { createKey } from "../governance/keys.ts";
import { API_VERSION } from "../http/api-version.ts";
import { sealSecret } from "./secrets.ts";
import { createShopApp } from "../server.ts";
import { settleBackgroundDeliveries } from "../webhooks/outbox.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { settleWebhookDeliveries } from "../events/webhooks.ts";

const MARK = "ALPHA-PRIVATE";
const SHARED_EMAIL = "shopper@example.com";
const ADMIN_TOKEN = "isolation-admin-token";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

type Json = any;

describe("two shops in one database", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let A: Shop;
  let B: Shop;
  const stripeA = new FakeStripe();
  const stripeB = new FakeStripe();
  let appA: Pick<CustomerTestApp, "app" | "mailbox">;
  let appB: typeof appA;
  let keyA: string;
  let keyB: string;
  const a = { token: "token-of-shop-a", product: "", variantA: "", orderId: "", orderNumber: 0, customerId: "", cartId: "", cartToken: "", cartKey: "", openSession: "", openCheckoutId: "", openCartToken: "", govRequestId: "" };
  /** Everything B was ever told. A's marker and ids must not be in any of it. */
  const heard: string[] = [];

  const shopPorts = (stripe: FakeStripe) => {
    const secret = randomBytes(32).toString("hex");
    const webhookSecret = randomBytes(32).toString("hex");
    const mailbox = new Mailbox();
    return { mailbox, stripe, secret, webhookSecret };
  };

  const originalKey = process.env.ARCHWAY_SECRETS_KEY;
  const portsA = shopPorts(stripeA);
  const portsB = shopPorts(stripeB);

  const settle = async () => { await settleBackgroundDeliveries(); await settleBackgroundEmails(); await settleWebhookDeliveries(); };

  /** A sha-256 of every row of `orgId` in every table that has an org_id column. Equal before and after means nothing of that org changed. */
  const fingerprint = async (orgId: string): Promise<Record<string, string>> => {
    const { rows: tables } = await t.pool.query<{ table_name: string }>(
      `select c.table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
       where c.table_schema = 'base' and c.column_name = 'org_id' and t.table_type = 'BASE TABLE' order by 1`);
    const out: Record<string, string> = {};
    for (const { table_name } of tables) {
      const { rows } = await t.pool.query(`select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h, count(*)::int as n from base."${table_name}" x where x.org_id = $1`, [orgId]);
      out[table_name] = `${rows[0].n}:${rows[0].h}`;
    }
    return out;
  };

  const storefront = async (token: string, graphql: string, variables: Json = {}) => {
    const res = await appB.app.request(`/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token }, body: JSON.stringify({ query: graphql, variables }),
    });
    const text = await res.text();
    heard.push(text);
    return { status: res.status, json: JSON.parse(text) as Json };
  };
  const admin = async (key: string, method: string, path: string, body?: unknown) => {
    const res = await appB.app.request(`/admin/v1/orgs${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    heard.push(text);
    return { status: res.status, json: (text ? JSON.parse(text) : null) as Json };
  };

  before(async () => {
    t = await testDatabase("iso");
    A = await seedShop(t.db, { stockA: 5 });
    B = await seedShop(t.db, { stockA: 5 });
    // The shops overlap on handle ("tee"), SKU ("TEE-S"), legacy ids (100, 11, 12), discount codes (SAVE10, FIVEOFF, FREE) and, below, order numbers and the customer's email.
    await t.db.update(shops).set({ storefrontTokenSha256: sha(a.token), name: `Shop ${MARK}` }).where(eq(shops.orgId, A.orgId));
    await t.db.update(shops).set({ storefrontTokenSha256: sha("token-of-shop-b"), name: "Shop B" }).where(eq(shops.orgId, B.orgId));
    await t.db.update(products).set({ title: `Tee ${MARK}`, description: `About ${MARK}` }).where(eq(products.orgId, A.orgId));
    await t.db.update(variants).set({ title: `Small ${MARK}` }).where(and(eq(variants.orgId, A.orgId), eq(variants.legacyId, 11n)));
    await t.db.update(variants).set({ sku: "TEE-S" }).where(and(eq(variants.orgId, A.orgId), eq(variants.legacyId, 11n)));
    await t.db.update(variants).set({ sku: "TEE-S" }).where(and(eq(variants.orgId, B.orgId), eq(variants.legacyId, 11n)));
    [{ id: a.product }] = await t.db.select({ id: products.id }).from(products).where(eq(products.orgId, A.orgId));
    a.variantA = A.A.id;

    const ports = new Map<string, typeof portsA>([[A.orgId, portsA], [B.orgId, portsB]]);
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    for (const [orgId, shop] of ports) {
      const publicUrl = orgId === A.orgId ? "https://a.shop.test" : "https://b.shop.test";
      await t.db.insert(shopSettingsRows).values({ orgId, settings: {
        "urls.publicUrl": publicUrl, "urls.storefrontUrl": publicUrl, "email.from": "Shop <shop@archway.test>",
        "stripe.publishableKey": "pk_test_fixture",
      } });
      for (const [name, value] of [["stripe.webhookSecret", shop.webhookSecret], ["customer.secret", shop.secret]]) {
        const { keyId, ciphertext } = sealSecret(orgId, name, value, "isolation-fixture");
        await t.db.insert(shopSecrets).values({ orgId, name, keyId, ciphertext });
      }
    }
    const app = await createShopApp(t.db, {
      env: { ARCHWAY_ADMIN_TOKEN: ADMIN_TOKEN, ARCHWAY_ADMIN_TOKEN_ORG: B.orgId, EMAIL_ALLOWED_RECIPIENTS: SHARED_EMAIL },
      forShop(orgId, checkout, ops) {
        const shop = ports.get(orgId)!;
        checkout.stripe = shop.stripe;
        ops.email.transport = shop.mailbox;
      },
    });
    appA = { mailbox: portsA.mailbox, app: app as Hono };
    appB = { mailbox: portsB.mailbox, app: app as Hono };
    keyA = (await createKey(t.db, { orgId: A.orgId, kind: "person", display: "A owner", role: "owner" })).key;
    keyB = (await createKey(t.db, { orgId: B.orgId, kind: "person", display: "B owner", role: "owner" })).key;

    // Shop A's life: a paid order, an open checkout, an open cart, a customer account.
    const paid = await beginCheckout(appA.app, A, stripeA, [{ variant: A.A, quantity: 1, attributes: [{ key: "engraving", value: MARK }] }], ["SAVE10"], SHARED_EMAIL);
    const completed = await deliver(appA.app, A.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: paid.checkout.id, orgId: A.orgId, sessionId: paid.sessionId, amountTotal: 2300, email: SHARED_EMAIL })), portsA.webhookSecret);
    assert.equal(completed.status, 200);
    const [order] = await t.db.select().from(orders).where(eq(orders.orgId, A.orgId));
    a.orderId = order.id; a.orderNumber = order.number;
    await t.db.update(customers).set({ firstName: MARK }).where(eq(customers.orgId, A.orgId));
    [{ id: a.customerId }] = await t.db.select({ id: customers.id }).from(customers).where(eq(customers.orgId, A.orgId));
    const open = await beginCheckout(appA.app, A, stripeA, [{ variant: A.B, quantity: 2 }], [], SHARED_EMAIL);
    a.openSession = open.sessionId; a.openCheckoutId = open.checkout.id;
    const cart = await newCart(A, [{ variant: A.A, quantity: 1, attributes: [{ key: "note", value: MARK }] }]);
    a.cartId = `gid://shopify/Cart/${cart.token}?key=${cart.key}`; a.cartToken = cart.token; a.cartKey = cart.key;
    const aEdit = await appA.app.request(`/admin/v1/orgs/${A.orgId}/products/${a.product}`, {
      method: "PATCH", headers: { authorization: `Bearer ${keyA}`, "content-type": "application/json" }, body: JSON.stringify({ expectedVersion: 1, vendor: `Vendor ${MARK}` }),
    });
    assert.equal(aEdit.status, 200, await aEdit.text());
    [{ id: a.govRequestId }] = await t.db.select({ id: govRequests.id }).from(govRequests).where(eq(govRequests.orgId, A.orgId));
    const clientA = await newClient(t.db, A.orgId);
    const inA = await signIn(appA, clientA, SHARED_EMAIL);
    assert.ok(inA.tokens.access_token);
    await settle();
  });
  after(async () => {
    if (originalKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = originalKey;
    await settle();
    await t?.drop();
  });

  test("B's storefront shows B's catalogue, and never A's, whatever the overlap", async () => {
    const tokenB = "token-of-shop-b";
    const list = await storefront(tokenB, `{ shop { name } products(first: 50) { nodes { id title handle variants(first: 10) { nodes { id title } } } } }`);
    assert.equal(list.status, 200);
    assert.equal(list.json.data.shop.name, "Shop B");
    assert.deepEqual(list.json.data.products.nodes.map((p: Json) => p.title), ["Tee"]);
    const search = await storefront(tokenB, `{ products(first: 10, query: "${MARK}") { nodes { id } } }`);
    assert.deepEqual(search.json.data.products.nodes, []);
    const byHandle = await storefront(tokenB, `{ product(handle: "tee") { id title description } }`);
    assert.equal(byHandle.json.data.product.title, "Tee");
    // Shop A's token answers with A's catalogue: the overlap is real, so the isolation above is the shops' doing and not an empty result.
    const mine = await storefront(a.token, `{ product(handle: "tee") { title } }`);
    assert.equal(mine.json.data.product.title, `Tee ${MARK}`);
    heard.length = heard.length - 1; // that answer was for A and is not something B was told
  });

  test("B cannot read or change A's cart with B's token", async () => {
    const before = await fingerprint(A.orgId);
    const asked = await storefront("token-of-shop-b", `{ cart(id: "${a.cartId}") { id note lines(first: 5) { nodes { attributes { key value } } } } }`);
    assert.equal(asked.json.data.cart, null);
    // The control: A's own token reads the same cart, so the null above is the shop boundary and not a malformed id.
    const control = await storefront(a.token, `{ cart(id: "${a.cartId}") { id } }`);
    assert.equal(control.json.data.cart?.id, a.cartId);
    heard.length = heard.length - 1;
    const changed = await storefront("token-of-shop-b", `mutation($id: ID!, $l: [CartLineInput!]!) { cartLinesAdd(cartId: $id, lines: $l) { cart { id } userErrors { message } } }`,
      { id: a.cartId, l: [{ merchandiseId: B.B.gid, quantity: 3 }] });
    // Shopify's answer to an add on a cart it does not know (conformance/events fixture 108): a new cart, in the caller's shop, with the lines, and
    // "The specified cart does not exist." So B gets a cart of its own, never A's.
    const answered = changed.json.data?.cartLinesAdd;
    assert.notEqual(answered?.cart?.id ?? null, a.cartId);
    assert.deepEqual(answered?.userErrors?.map((e: { message: string }) => e.message), ["The specified cart does not exist."]);
    assert.deepEqual(await fingerprint(A.orgId), before);
  });

  test("B carts, discounts and checkout start with the same codes and ids touch only B", async () => {
    const before = await fingerprint(A.orgId);
    const stripeSessionsA = stripeA.sessions.size;
    const created = await storefront("token-of-shop-b", `mutation($i: CartInput!) { cartCreate(input: $i) { cart { id checkoutUrl discountCodes { code applicable } lines(first: 5) { nodes { merchandise { ... on ProductVariant { id title } } } } } userErrors { message } } }`,
      { i: { lines: [{ merchandiseId: B.A.gid, quantity: 1 }], discountCodes: ["SAVE10"], buyerIdentity: { email: SHARED_EMAIL } } });
    const cart = created.json.data.cartCreate.cart;
    assert.deepEqual(created.json.data.cartCreate.userErrors, []);
    assert.equal(cart.lines.nodes[0].merchandise.title, "Small", "the variant with the same legacy id is B's");
    assert.deepEqual(cart.discountCodes, [{ code: "SAVE10", applicable: true }]);
    const url = new URL(cart.checkoutUrl);
    assert.equal(url.origin, "https://b.shop.test");
    const started = await appB.app.request(`${url.pathname}${url.search}`);
    heard.push(await started.text());
    assert.ok(started.status === 200 || started.status === 303, `checkout start answered ${started.status}`);
    assert.equal(stripeB.sessions.size, 1, "B's checkout is in B's Stripe");
    assert.equal(stripeA.sessions.size, stripeSessionsA, "A's Stripe was not asked for anything");
    assert.deepEqual(await fingerprint(A.orgId), before);
  });

  test("a Stripe event for A's open checkout, sent to B's webhook endpoint, changes nothing in A", async () => {
    await settle();
    const before = await fingerprint(A.orgId);
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: a.openCheckoutId, orgId: A.orgId, sessionId: a.openSession, amountTotal: 4000, email: SHARED_EMAIL, paymentIntent: "pi_test_open" }));
    assert.equal((await deliver(appB.app, B.orgId, event, portsA.webhookSecret)).status, 400);
    const res = await deliver(appB.app, B.orgId, event, portsB.webhookSecret);
    assert.equal(res.status, 200);
    heard.push(await res.text());
    await settle();
    assert.deepEqual(await fingerprint(A.orgId), before, "the checkout of A stayed open and no order was made in A");
    const aOrders = await t.db.select().from(orders).where(eq(orders.orgId, A.orgId));
    assert.equal(aOrders.length, 1);
  });

  test("B's sign-in with an email that A also has makes B's own customer and shows none of A's orders", async () => {
    await settle();
    const before = await fingerprint(A.orgId);
    const clientB = await newClient(t.db, B.orgId);
    const inB = await signIn(appB, clientB, SHARED_EMAIL);
    const me = await customerQuery(appB, inB.tokens.access_token, `{ customer { id emailAddress { emailAddress } firstName orders(first: 10) { nodes { id name } } } }`);
    heard.push(JSON.stringify(me.json));
    assert.equal(me.status, 200, JSON.stringify(me.json));
    assert.equal(me.json.data.customer.emailAddress.emailAddress, SHARED_EMAIL);
    assert.notEqual(me.json.data.customer.firstName, MARK);
    assert.deepEqual(me.json.data.customer.orders.nodes, []);
    const [mine] = await t.db.select().from(customers).where(and(eq(customers.orgId, B.orgId), eq(customers.email, SHARED_EMAIL)));
    assert.ok(mine && mine.id !== a.customerId);
    await settle();
    assert.deepEqual(await fingerprint(A.orgId), before);
  });

  test("B's staff key reads B and refuses A's path; the shared token on B's path shows B only", async () => {
    // B gets an order of its own, with A's order number, so the two shops overlap on the number too.
    const paid = await beginCheckout(appB.app, B, stripeB, [{ variant: B.A, quantity: 1 }], [], SHARED_EMAIL);
    const completed = await deliver(appB.app, B.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: paid.checkout.id, orgId: B.orgId, sessionId: paid.sessionId, amountTotal: 2500, email: SHARED_EMAIL })), portsB.webhookSecret);
    assert.equal(completed.status, 200);
    await settle();
    const before = await fingerprint(A.orgId);

    const list = await admin(keyB, "GET", `/${B.orgId}/orders`);
    assert.equal(list.status, 200, JSON.stringify(list.json));
    const items: Json[] = list.json.orders ?? list.json.items ?? list.json.nodes ?? list.json;
    assert.equal(items.length, 1);
    assert.equal(items[0].number, a.orderNumber, "B's order has the same number as A's");
    const detail = await admin(keyB, "GET", `/${B.orgId}/orders/${a.orderNumber}`);
    assert.equal(detail.status, 200);
    assert.notEqual(detail.json.order?.id ?? detail.json.id, a.orderId);
    const customersList = await admin(keyB, "GET", `/${B.orgId}/customers?email=${encodeURIComponent(SHARED_EMAIL)}`);
    assert.equal(customersList.status, 200, JSON.stringify(customersList.json));
    assert.ok(!JSON.stringify(customersList.json).includes(MARK));

    // B's credentials mean nothing in A, and the shared token on B's path cannot be pointed at A's rows by id.
    assert.equal((await admin(keyB, "GET", `/${A.orgId}/orders`)).status, 401);
    assert.equal((await admin(keyB, "GET", `/${A.orgId}/orders/${a.orderNumber}`)).status, 401);
    const sharedOnB = await admin(ADMIN_TOKEN, "GET", `/${B.orgId}/orders/${a.orderNumber}`);
    assert.equal(sharedOnB.status, 200);
    assert.ok(!JSON.stringify(sharedOnB.json).includes(a.orderId));
    const reach = await admin(keyB, "PATCH", `/${B.orgId}/products/${a.product}`, { expectedVersion: 1, title: "taken over" });
    assert.ok(reach.status === 404 || reach.status === 409 || reach.status === 400, `a write to A's product id through B's path answered ${reach.status}`);
    assert.deepEqual(await fingerprint(A.orgId), before);
  });

  test("B refunds its order through its own Stripe account", async () => {
    await settle();
    const before = await fingerprint(A.orgId);
    const response = await admin(keyB, "POST", `/${B.orgId}/orders/${a.orderNumber}/refunds`, { amountMinor: 100, reason: "Damaged item" });
    assert.equal(response.status, 201);
    assert.equal(stripeB.refundCalls.length, 1);
    assert.equal(stripeB.refundCalls[0].params.amount, 100);
    assert.equal(stripeA.refundCalls.length, 0);
    const [order] = await t.db.select().from(orders).where(eq(orders.orgId, B.orgId));
    assert.equal(order.refundedMinor, 100n);
    await settle();
    assert.deepEqual(await fingerprint(A.orgId), before);
  });

  test("B's UCP lookup and product feed return B's overlapping variant", async () => {
    const before = await fingerprint(A.orgId);
    const headers = { "content-type": "application/json", "x-shopify-storefront-access-token": "token-of-shop-b" };
    const lookup = await appB.app.request("/api/ucp/mcp", {
      method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "lookup_catalog", arguments: { meta: { "ucp-agent": { profile: "https://agent.example/profile" } }, catalog: { ids: [B.A.gid] } },
      } }),
    });
    assert.equal(lookup.status, 200);
    const answer = await lookup.text();
    heard.push(answer);
    const [product] = JSON.parse(answer).result.structuredContent.products;
    assert.equal(product.title, "Tee");
    assert.equal(product.variants[0].sku, "TEE-S");
    const feed = await appB.app.request("/feeds/google/products.json", { headers });
    assert.equal(feed.status, 200);
    const body = await feed.text();
    heard.push(body);
    assert.match(JSON.parse(body).items.find((v: Json) => v.id === "TEE-S").title, /Tee/);
    assert.deepEqual(await fingerprint(A.orgId), before);
  });

  test("a governed write in B is decided and recorded in B's ledger, and B cannot reach A's request", async () => {
    await settle();
    const before = await fingerprint(A.orgId);
    const ledgerB = async () => (await t.db.select().from(govRequests).where(eq(govRequests.orgId, B.orgId))).length;
    const ledgerBefore = await ledgerB();
    const [bProduct] = await t.db.select().from(products).where(eq(products.orgId, B.orgId));
    const edited = await admin(keyB, "PATCH", `/${B.orgId}/products/${bProduct.id}`, { expectedVersion: bProduct.version, title: "Tee B, edited" });
    assert.equal(edited.status, 200, JSON.stringify(edited.json));
    const [after] = await t.db.select().from(products).where(eq(products.id, bProduct.id));
    assert.equal(after.title, "Tee B, edited");
    assert.equal(await ledgerB(), ledgerBefore + 1, "the write went through governance and left a request in B's ledger");
    const [stillA] = await t.db.select().from(products).where(eq(products.id, a.product));
    assert.equal(stillA.title, `Tee ${MARK}`);
    // A's request is in A's ledger. B's key, on B's path, cannot see it, approve it or run it.
    const [mine] = await t.db.select().from(govRequests).where(eq(govRequests.id, a.govRequestId));
    assert.equal(mine.orgId, A.orgId);
    for (const verb of ["approve", "reject", "execute"]) {
      const res = await admin(keyB, "POST", `/${B.orgId}/approvals/${a.govRequestId}/${verb}`, {});
      assert.ok(res.status >= 400 && res.status < 500, `${verb} of A's request through B answered ${res.status}`);
    }
    await settle();
    assert.deepEqual(await fingerprint(A.orgId), before);
  });

  test("nothing B was told contains anything of A", () => {
    const everything = heard.join("\n");
    assert.ok(everything.length > 1000, "B heard something");
    for (const needle of [MARK, A.orgId, a.product, a.orderId, a.customerId, a.cartToken, a.cartKey, a.openSession, a.token, keyA]) {
      assert.ok(!everything.includes(needle), "B received data reserved for shop A");
    }
  });

  test("the control: the same event, sent to A's own endpoint, is processed", async () => {
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: a.openCheckoutId, orgId: A.orgId, sessionId: a.openSession, amountTotal: 4000, email: SHARED_EMAIL, paymentIntent: "pi_test_open" }));
    assert.equal((await deliver(appA.app, A.orgId, event, portsA.webhookSecret)).status, 200);
    await settle();
    assert.equal((await t.db.select().from(orders).where(eq(orders.orgId, A.orgId))).length, 2, "so the quiet answer above was the endpoint's org, not a broken event");
  });

  test("the invariant sees a row that points into another org, and the database has none", async () => {
    // The shops are seeded straight into the tables, so stock has no ledger rows; only the isolation rules are asked about here.
    const isolation = async (db: Parameters<typeof checkInvariants>[0]) => (await checkInvariants(db)).filter((v) => /another_org|cross_orgs|platform_apps_has_org/.test(v.invariant));
    assert.deepEqual(await isolation(t.pool), []);
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      // A line of A's order that names B's variant: no foreign key covers the column, so only the invariant can see it.
      await client.query("alter table base.cm__order_lines disable trigger user");
      await client.query("update base.cm__order_lines set variant_id = $1 where org_id = $2", [B.A.id, A.orgId]);
      await client.query(`update base.cm__customer_tokens set client_id = (
        select client_id from base.cm__customer_account_clients where org_id = $1 limit 1
      ) where org_id = $2`, [B.orgId, A.orgId]);
      const seen = (await isolation(client)).map((v) => v.invariant);
      assert.ok(seen.includes("order_line_points_into_another_org"), seen.join());
      assert.ok(seen.includes("oauth_client_in_another_org"), seen.join());
      await client.query("rollback");
      await client.query("begin");
      // A key that does not carry org_id on both sides could let a row point into another org; the catalog check says so.
      await client.query("create table base.cm__plant (org_id uuid not null, other uuid references base.cm__shops (org_id))");
      assert.ok((await isolation(client)).some((v) => v.invariant === "fk_can_cross_orgs"));
      await client.query("rollback");
      await client.query("begin");
      // Only cm__apps.platform_app_id may point at the platform's app catalogue without org_id; another key into it is reported.
      await client.query("create table base.cm__plant (org_id uuid not null, platform_app_id uuid references base.cm__platform_apps (id))");
      assert.deepEqual((await isolation(client)).map((v) => [v.invariant, v.ref]), [["fk_can_cross_orgs", "base.cm__plant"]]);
      await client.query("rollback");
      await client.query("begin");
      // The exemption holds only while the catalogue belongs to no shop.
      await client.query("alter table base.cm__platform_apps add column org_id uuid");
      assert.ok((await isolation(client)).some((v) => v.invariant === "platform_apps_has_org_column"));
    } finally {
      await client.query("rollback");
      client.release();
    }
    assert.deepEqual(await isolation(t.pool), []);
  });
});
