// What an app's access token may read and write: the table of scopes against fields, the order window, personal data and the app fields.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { isObjectType } from "graphql";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { adminGraphqlSchema } from "../admin-graphql/schema.ts";
import { createHmac } from "node:crypto";
import { deliverWebhooks, settleWebhookDeliveries } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { MUTATION_NEEDS, TAGGABLE, TYPE_NEEDS } from "./guard.ts";
import { isScopeHandle, SCOPES } from "./scopes.ts";

type Json = any;
const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false };

describe("the guard's tables cover the schema", () => {
  test("every object type and every mutation is listed, and every scope named is a real scope", async () => {
    const schema = await adminGraphqlSchema();
    // Connections, edges, payloads and the error types of payloads carry no data of their own; the guard checks what they hold.
    const objects = Object.values(schema.getTypeMap()).filter((t) => isObjectType(t) && !t.name.startsWith("__")).map((t) => t.name)
      .filter((n) => !/(Connection|Edge|Payload|UserError)$/.test(n) && n !== "AppUninstallAppUninstallError");
    assert.ok(objects.includes("Product") && objects.includes("Order") && objects.includes("WebhookSubscription"), "the list of object types is real");
    assert.deepEqual(objects.filter((n) => !(n in TYPE_NEEDS)).sort(), [], "an object type has no entry in TYPE_NEEDS (give it its scopes, or [] to leave it open)");
    const mutations = Object.keys((schema.getMutationType()!).getFields());
    assert.deepEqual(mutations.filter((m) => !(m in MUTATION_NEEDS)).sort(), [], "a mutation has no entry in MUTATION_NEEDS");
    for (const need of [...Object.values(TYPE_NEEDS), ...Object.values(MUTATION_NEEDS), ...Object.values(TAGGABLE)]) for (const h of need) assert.ok(isScopeHandle(h), h);
  });
});

describe("scopes against fields", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let orgId: string;
  let owner: { id: string; key: string };
  let restoreLog: () => void;
  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("guard");
    const shop = await seedShop(t.db, { stockA: 25 });
    orgId = shop.orgId;
    owner = await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Owner" });
    const stripe = new FakeStripe();
    app = await createApp(t.db, fakeDeps(stripe), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}), events: config });
    const co = await beginCheckout(app as never, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "ada@example.com");
    const ev = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: co.checkout.id, orgId, sessionId: co.sessionId, amountTotal: Number(co.checkout.totalMinor), email: "ada@example.com" }));
    assert.equal((await deliver(app as never, orgId, ev)).status, 200);
  });
  after(async () => { await settleWebhookDeliveries(); restoreLog(); await t.drop(); });

  const s = {
    get orgId() { return orgId; },
    async admin(method: string, path: string, body?: unknown) {
      const res = await app.request(`/admin/v1/orgs/${orgId}${path}`, { method, headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as Json };
    },
    async ok(method: string, path: string, body?: unknown, status = 200) {
      const res = await this.admin(method, path, body);
      assert.equal(res.status, status, JSON.stringify(res.json));
      return res.json;
    },
    t_pool_rows_raw: (sql: string, params: unknown[] = []) => t.pool.query(sql, params),
  };

  const gql = async (token: string, query: string, variables: Json = {}) => {
    const res = await app.request("/admin/api/2026-10/graphql.json", { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token }, body: JSON.stringify({ query, variables }) });
    return { status: res.status, headers: res.headers, json: (await res.json()) as Json };
  };
  let n = 0;
  const tokenFor = async (scopes: string[]) => {
    const made = await s.ok("POST", "/apps", { title: `Guard ${++n}`, kind: "custom", scopes }, 201);
    return (await s.ok("POST", `/apps/${made.app.id}/install`, {})).accessToken as string;
  };

  // The expectations are written out here on purpose: they are not read from the guard's own table.
  const READS: { name: string; query: string; field: string; anyOf: string[] }[] = [
    { name: "productsCount", query: "{ productsCount { count } }", field: "productsCount", anyOf: ["read_products"] },
    { name: "productVariantsCount", query: "{ productVariantsCount { count } }", field: "productVariantsCount", anyOf: ["read_products"] },
    { name: "ordersCount", query: "{ ordersCount { count } }", field: "ordersCount", anyOf: ["read_orders"] },
    { name: "customersCount", query: "{ customersCount { count } }", field: "customersCount", anyOf: ["read_customers"] },
    { name: "collectionsCount", query: "{ collectionsCount { count } }", field: "collectionsCount", anyOf: ["read_products"] },
    { name: "locationsCount", query: "{ locationsCount { count } }", field: "locationsCount", anyOf: ["read_locations", "read_inventory"] },
    { name: "products", query: "{ products(first: 1) { nodes { id title } } }", field: "products", anyOf: ["read_products"] },
    { name: "product by node", query: "{ products(first: 1) { nodes { id } } }", field: "products", anyOf: ["read_products"] },
    { name: "customers", query: "{ customers(first: 1) { nodes { id } } }", field: "customers", anyOf: ["read_customers"] },
    { name: "orders", query: "{ orders(first: 1) { nodes { id name } } }", field: "orders", anyOf: ["read_orders"] },
    { name: "inventory items", query: "{ inventoryItems(first: 1) { nodes { id sku } } }", field: "inventoryItems", anyOf: ["read_inventory", "read_products"] },
    { name: "locations", query: "{ locations(first: 1) { nodes { id name } } }", field: "locations", anyOf: ["read_locations", "read_inventory"] },
    { name: "collections", query: "{ collections(first: 1) { nodes { id title } } }", field: "collections", anyOf: ["read_products"] },
    { name: "shop", query: "{ shop { name } }", field: "shop", anyOf: [] },
    // SUB-APP-OWNERSHIP2: Shopify's alternatives for selling plan groups.
    { name: "selling plan groups", query: "{ sellingPlanGroups(first: 1) { nodes { id name } } }", field: "sellingPlanGroups", anyOf: ["read_products", "read_purchase_options"] },
  ];
  const expandRead = (granted: string) => (granted.startsWith("write_") ? [granted, granted.replace("write_", "read_")] : [granted]);

  const API_SCOPES = SCOPES.filter((sc) => sc.support === "api" && sc.kind === "admin").map((sc) => sc.handle);

  test("each supported scope allows its fields and denies the others", async () => {
    assert.ok(API_SCOPES.length >= 15, `${API_SCOPES.length} api scopes`);
    for (const scope of API_SCOPES) {
      const token = await tokenFor([scope]);
      const held = new Set(expandRead(scope));
      for (const r of READS) {
        const out = await gql(token, r.query);
        assert.equal(out.status, 200);
        const allowed = r.anyOf.length === 0 || r.anyOf.some((h) => held.has(h));
        if (allowed) assert.equal(out.json.errors, undefined, `${scope} should read ${r.name}: ${JSON.stringify(out.json.errors)}`);
        else {
          assert.equal(out.json.errors?.[0]?.extensions?.code, "ACCESS_DENIED", `${scope} should not read ${r.name}`);
          assert.ok(out.json.data === null || out.json.data[r.field] === null);
          assert.deepEqual(out.json.errors[0].path, [r.field]);
          assert.match(out.json.errors[0].message, new RegExp(`^Access denied for ${r.field} field\\. Required access: \`${r.anyOf[0]}\` access scope`));
          assert.equal(out.json.errors[0].extensions.documentation, "https://shopify.dev/api/usage/access-scopes");
          assert.match(out.json.errors[0].extensions.requiredAccess, /access scope\.$/);
        }
      }
    }
  });

  test("a denied nullable field leaves the rest of the query to run; a denied non-null one answers data: null, as Shopify does", async () => {
    const token = await tokenFor(["read_products"]);
    const out = await gql(token, "{ shop { name } customer(id: \"gid://shopify/Customer/1\") { id } products(first: 1) { nodes { id } } }");
    assert.equal(out.json.data.shop.name.length > 0, true);
    assert.equal(out.json.data.customer, null);
    assert.ok(out.json.data.products.nodes.length > 0, "the seeded shop has a product");
    assert.equal(out.json.errors.length, 1);
    const whole = await gql(token, "{ shop { name } customers(first: 1) { nodes { id } } }");
    assert.equal(whole.json.data, null);
    assert.equal(whole.json.errors[0].extensions.code, "ACCESS_DENIED");
  });

  test("a field inside an object needs its own scope: an order's customer needs read_customers", async () => {
    const q = "{ orders(first: 1) { nodes { id customer { id } } } }";
    const without = await gql(await tokenFor(["read_orders"]), q);
    const withBoth = await gql(await tokenFor(["read_orders", "read_customers"]), q);
    if (without.json.data.orders.nodes.length) {
      assert.ok(without.json.errors.some((e: Json) => e.extensions.code === "ACCESS_DENIED" && e.path.join(".").endsWith("customer")), JSON.stringify(without.json));
    }
    assert.equal(withBoth.json.errors, undefined);
  });

  test("a staff key is not limited by scopes", async () => {
    const out = await gql(owner.key, "{ customers(first: 1) { nodes { id } } orders(first: 1) { nodes { id } } }");
    assert.equal(out.json.errors, undefined);
    assert.ok(out.json.data.orders.nodes.length > 0);
  });

  test("node and nodes check the type of each id", async () => {
    const token = await tokenFor(["read_products"]);
    const product = (await gql(token, "{ products(first: 1) { nodes { id } } }")).json.data.products.nodes[0].id;
    const ok = await gql(token, "query($id: ID!) { node(id: $id) { id } }", { id: product });
    assert.equal(ok.json.data.node.id, product);
    const denied = await gql(token, "query($id: ID!) { node(id: $id) { id } }", { id: "gid://shopify/Customer/1" });
    assert.equal(denied.json.errors[0].extensions.code, "ACCESS_DENIED");
    const many = await gql(token, "query($ids: [ID!]!) { nodes(ids: $ids) { id } }", { ids: [product, "gid://shopify/Order/1"] });
    assert.equal(many.json.data.nodes[0].id, product);
    assert.equal(many.json.data.nodes[1], null);
    assert.equal(many.json.errors[0].extensions.code, "ACCESS_DENIED");
    assert.deepEqual(many.json.errors[0].path, ["nodes", 1]);
  });

  test("mutations need their scopes, and tagsAdd the scope of what it tags", async () => {
    const readOnly = await tokenFor(["read_products", "read_orders", "read_inventory"]);
    const create = "mutation { productCreate(product: { title: \"Guarded\" }) { product { id } userErrors { message } } }";
    const denied = await gql(readOnly, create);
    assert.equal(denied.json.errors[0].extensions.code, "ACCESS_DENIED");
    assert.match(denied.json.errors[0].message, /^Access denied for productCreate field\. Required access: `write_products` access scope\.$/);
    assert.equal(denied.json.data.productCreate, null);

    const writer = await tokenFor(["write_products"]);
    const made = await gql(writer, create);
    assert.equal(made.json.errors, undefined, JSON.stringify(made.json));
    const id = made.json.data.productCreate.product.id;
    assert.match(id, /^gid:\/\/shopify\/Product\//);
    const tag = (token: string, target: string) => gql(token, "mutation($id: ID!) { tagsAdd(id: $id, tags: [\"x\"]) { userErrors { message } } }", { id: target });
    assert.equal((await tag(writer, id)).json.errors, undefined);
    assert.equal((await tag(writer, "gid://shopify/Order/1")).json.errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal((await tag(readOnly, id)).json.errors[0].extensions.code, "ACCESS_DENIED");
    const group = await gql(writer, "mutation { sellingPlanGroupDelete(id: \"gid://shopify/SellingPlanGroup/1\") { userErrors { message } } }");
    assert.match(group.json.errors[0].message, /^Access denied for sellingPlanGroupDelete field\. Required access: `write_purchase_options` access scope\.$/);
    const fulfil = await gql(writer, "mutation { fulfillmentCreate(fulfillment: { lineItemsByFulfillmentOrder: [] }) { userErrors { message } } }");
    assert.match(fulfil.json.errors[0].message, /`write_assigned_fulfillment_orders` access scope, `write_merchant_managed_fulfillment_orders` access scope or `write_third_party_fulfillment_orders` access scope\.$/);
  });

  test("a mutation's payload is checked like any field: a fulfillment writer cannot read the order through it", async () => {
    const [{ legacy_id }] = (await s.t_pool_rows_raw("select legacy_id from base.cm__orders where org_id = $1 limit 1", [s.orgId])).rows;
    const make = (selection: string) => `mutation { fulfillmentCreate(fulfillment: { lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: "gid://shopify/FulfillmentOrder/${legacy_id}" }], notifyCustomer: false }) { fulfillment { id ${selection} } userErrors { message code } } }`;
    const writer = await tokenFor(["write_merchant_managed_fulfillment_orders"]);
    const out = await gql(writer, make("order { name totalPriceSet { shopMoney { amount } } }"));
    assert.ok(out.json.errors?.some((e: Json) => e.extensions.code === "ACCESS_DENIED" && e.path.join(".").endsWith("order")), JSON.stringify(out.json));
    assert.equal(JSON.stringify(out.json).includes("totalPriceSet\":{\"shopMoney"), false);
    // The fulfillment itself is what the mutation is for, and reading it needs no order scope.
    const ok = await gql(await tokenFor(["write_merchant_managed_fulfillment_orders"]), make(""));
    assert.equal(ok.json.errors, undefined, JSON.stringify(ok.json));
  });

  test("webhook topics that carry customer data need read_customers, and narrowing the grant ends the subscriptions it no longer allows", async () => {
    const made = await s.ok("POST", "/apps", { title: "Hooks", kind: "custom", scopes: ["read_orders", "read_products"] }, 201);
    const token = (await s.ok("POST", `/apps/${made.app.id}/install`, {})).accessToken as string;
    const subscribe = (topic: string) => gql(token, `mutation { webhookSubscriptionCreate(topic: ${topic}, webhookSubscription: { uri: "https://hooks.example.com/${topic.toLowerCase()}", format: JSON }) { webhookSubscription { id } userErrors { message code } } }`);
    const orders = (await subscribe("ORDERS_CREATE")).json.data.webhookSubscriptionCreate;
    assert.equal(orders.webhookSubscription, null);
    assert.equal(orders.userErrors[0].code, "ACCESS_DENIED");
    assert.match(orders.userErrors[0].message, /read_customers/);
    assert.equal((await subscribe("PRODUCTS_CREATE")).json.data.webhookSubscriptionCreate.userErrors.length, 0);
    assert.equal((await subscribe("APP_UNINSTALLED")).json.data.webhookSubscriptionCreate.userErrors.length, 0);
    // The owner re-installs with a smaller grant: products and the app's own topic stay only when still allowed.
    await s.ok("POST", `/apps/${made.app.id}/install`, { scopes: ["read_orders"] });
    const left = await s.t_pool_rows_raw("select topic from base.cm__webhook_subscriptions where org_id = $1 and installation_id is not null and callback_url like 'https://hooks.example.com/%' order by topic", [s.orgId]);
    assert.deepEqual(left.rows.map((r: Json) => r.topic), ["app/uninstalled"]);
    await s.t_pool_rows_raw("delete from base.cm__webhook_subscriptions where org_id = $1 and callback_url like 'https://hooks.example.com/%'", [s.orgId]);
  });

  test("the governed write names the app as the actor", async () => {
    const token = await tokenFor(["write_products"]);
    await gql(token, "mutation { productCreate(product: { title: \"Who made me\" }) { product { id } } }");
    const { rows } = await s.t_pool_rows_raw("select requester from base.cm__gov_requests where action = 'cm.product.create' order by created_at desc limit 1");
    const who = rows[0].requester;
    assert.equal(who.kind, "agent");
    assert.match(who.display, /^Guard \d+$/);
    assert.ok(who.app.installationId && who.app.clientId && who.onBehalfOf, "the app, its installation and the person it acts for are recorded");
  });

  test("orders older than 60 days need read_all_orders", async () => {
    const q = "{ orders(first: 250) { nodes { id } } }";
    const before = (await gql(await tokenFor(["read_orders"]), q)).json.data.orders.nodes.length;
    assert.ok(before > 0, "the seeded shop has orders");
    await s.t_pool_rows_raw("update base.cm__orders set created_at = now() - interval '90 days' where org_id = $1", [s.orgId]);
    assert.equal((await gql(await tokenFor(["read_orders"]), q)).json.data.orders.nodes.length, 0);
    assert.equal((await gql(await tokenFor(["read_orders", "read_all_orders"]), q)).json.data.orders.nodes.length, before);
  });

  test("customers' personal data needs read_customers", async () => {
    const q = "{ orders(first: 1) { nodes { email } } customers(first: 1) { nodes { email } } }";
    const orders = await gql(await tokenFor(["read_orders"]), q);
    assert.equal(orders.headers.get("x-archway-pii"), "redacted");
    const both = await gql(await tokenFor(["read_orders", "read_customers"]), q);
    assert.equal(both.headers.get("x-archway-pii"), null);
  });

  test("currentAppInstallation lists what was granted, and a removed token is refused", async () => {
    const made = await s.ok("POST", "/apps", { title: "Self", kind: "custom", scopes: ["read_products", "write_inventory"] }, 201);
    const token = (await s.ok("POST", `/apps/${made.app.id}/install`, {})).accessToken as string;
    const out = await gql(token, "{ currentAppInstallation { id accessScopes { handle } app { id title apiKey } } }");
    assert.deepEqual(out.json.data.currentAppInstallation.accessScopes.map((x: Json) => x.handle), ["read_products", "write_inventory"]);
    assert.equal(out.json.data.currentAppInstallation.app.apiKey, made.app.clientId);
    assert.match(out.json.data.currentAppInstallation.id, /^gid:\/\/shopify\/AppInstallation\/\d+$/);
    await s.ok("POST", `/apps/${made.app.id}/uninstall`, {});
    const gone = await gql(token, "{ shop { name } }");
    assert.equal(gone.status, 401);
  });

  test("an app subscribes within its scopes, is signed with its client secret, hears app/uninstalled and then has no subscriptions left", async () => {
    const made = await s.ok("POST", "/apps", { title: "Hooker", kind: "custom", scopes: ["read_products"] }, 201);
    const token = (await s.ok("POST", `/apps/${made.app.id}/install`, {})).accessToken as string;
    const subscribe = (topic: string, uri: string) => gql(token, "mutation($t: WebhookSubscriptionTopic!, $u: String!) { webhookSubscriptionCreate(topic: $t, webhookSubscription: { uri: $u, format: JSON }) { webhookSubscription { id topic uri endpoint { __typename ... on WebhookHttpEndpoint { callbackUrl } } } userErrors { field message code } } }", { t: topic, u: uri });
    const ok = await subscribe("PRODUCTS_CREATE", "https://app.example.com/p");
    assert.equal(ok.json.data.webhookSubscriptionCreate.userErrors.length, 0, JSON.stringify(ok.json));
    assert.equal(ok.json.data.webhookSubscriptionCreate.webhookSubscription.topic, "PRODUCTS_CREATE");
    await subscribe("APP_UNINSTALLED", "https://app.example.com/gone");
    const refused = await subscribe("ORDERS_CREATE", "https://app.example.com/o");
    assert.equal(refused.json.data.webhookSubscriptionCreate.webhookSubscription, null);
    assert.equal(refused.json.data.webhookSubscriptionCreate.userErrors[0].code, "ACCESS_DENIED");
    const mine = await gql(token, "{ webhookSubscriptions(first: 10) { nodes { topic } } }");
    assert.deepEqual(mine.json.data.webhookSubscriptions.nodes.map((n: Json) => n.topic).sort(), ["APP_UNINSTALLED", "PRODUCTS_CREATE"]);
    const other = await tokenFor(["read_products"]);
    assert.deepEqual((await gql(other, "{ webhookSubscriptions(first: 10) { nodes { topic } } }")).json.data.webhookSubscriptions.nodes, [], "another app sees none of them");

    const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
    const fetch = (async (url: string, init: RequestInit) => { sent.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) }); return new Response("", { status: 200 }); }) as unknown as typeof globalThis.fetch;
    await s.ok("POST", "/products", { title: "Hooked", handle: "hooked", status: "active" }, 201);
    await settleWebhookDeliveries();
    await deliverWebhooks(t.db, { ...config, onlyOrgId: orgId }, { fetch, now: new Date(Date.now() + 1000) });
    const product = sent.find((c) => c.url === "https://app.example.com/p");
    assert.ok(product, "products/create reached the app");
    const secret = (await s.ok("GET", `/apps/${made.app.id}/secret`)).clientSecret as string;
    assert.equal(product.headers["x-shopify-hmac-sha256"], createHmac("sha256", secret).update(product.body, "utf8").digest("base64"));

    sent.length = 0;
    const uninstalled = await gql(token, "mutation { appUninstall { app { id } userErrors { message } } }");
    assert.equal(uninstalled.json.errors, undefined, JSON.stringify(uninstalled.json));
    await settleWebhookDeliveries();
    await deliverWebhooks(t.db, { ...config, onlyOrgId: orgId }, { fetch, now: new Date(Date.now() + 2000) });
    assert.deepEqual(sent.map((c) => [c.url, c.headers["x-shopify-topic"]]), [["https://app.example.com/gone", "app/uninstalled"]], "only the app that left hears it, and only on its uninstall address");
    assert.equal(JSON.parse(sent[0].body).name.length > 0, true);
    assert.equal(sent[0].headers["x-shopify-hmac-sha256"], createHmac("sha256", secret).update(sent[0].body, "utf8").digest("base64"));
    const left = await t.pool.query("select 1 from base.cm__webhook_subscriptions where org_id = $1 and installation_id is not null and topic in ('app/uninstalled','products/create')", [orgId]);
    assert.equal(left.rowCount, 0, "the uninstall subscription ends once it was delivered");
  });

  test("an app token is not an admin API credential: /admin/v1 refuses it", async () => {
    const token = await tokenFor(["write_products", "write_orders", "write_customers"]);
    for (const path of [`/admin/v1/orgs/${orgId}/products`, `/admin/v1/orgs/${orgId}/apps`, "/admin/v1/me"]) {
      for (const headers of [{ authorization: `Bearer ${token}` }, { "x-shopify-access-token": token }] as Record<string, string>[]) {
        const res = await app.request(path, { headers });
        assert.equal(res.status, 401, path);
      }
    }
  });
});
